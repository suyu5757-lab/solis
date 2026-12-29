/**
 * Coopanion TTS 语音播报门禁（Speech Sanitizer Gate）v2.0
 *
 * 职责：无副作用纯函数，将准备送往本地 TTS（MLX Worker / streamvoice / tts_speak）的文本
 * 经过 4 层线性复杂度清洗管道，剥离代码块、Markdown 表格、URL、含空格 macOS/Unix/Windows 路径、
 * 任意长度技术文件名、技术标识符/哈希/日志行号与非白名单长英文，同时产出精确 UTF-16 `skippedSpans`
 * 供 Rev31 `voice-sync.js` 逐字音画同步使用。
 *
 * 绝不修改 UI 气泡或聊天记录原始文本。
 */

export interface SpeechSanitizerConfig {
  enabled: boolean;
  /** 不区分大小写的口语短英文白名单 */
  englishWhitelist: string[];
  /** 清洗后最少有效可读字符数（中文或白名单词/数字），默认 2 */
  minReadableChars: number;
  /** 整条流（CallStream）累计最大播报字数，默认 400 */
  maxStreamSpokenChars: number;
  /** 检测到结构化长报告/多条清单时的单条流播报字数上限（40–400，设 0 关闭），默认 120 */
  structuredReportMaxChars?: number;
  /** 整轮对话（Turn）跨多次 pet_say 共享的聊天播报总字数上限，默认 800 */
  maxTurnSpokenChars?: number;
  /** 句尾软溢出宽容字数：若当前块超出上限不超过该值则完整播完并封顶，不截断也不拼提示语，默认 25 */
  softOverflowChars?: number;
  /** 触发截断看屏提醒所需的最少被丢弃可读字数（条件 A），默认 50 */
  reminderMinDroppedChars?: number;
  /** 口语随机看屏提示池（可热配；设为空数组 [] 彻底静音，未提供时回退至 truncationSuffix） */
  truncationSuffixPool?: string[];
  /** 两次看屏提醒之间最少间隔的对话轮数，默认 3 */
  reminderCooldownTurns?: number;
  /** 两次看屏提醒之间最少间隔的毫秒数，默认 180000（3 分钟） */
  reminderCooldownMs?: number;
  /** 仅在 CallStream.finish() 且 chunks===0 且命中技术内容剥离时触发；空串表示静音 */
  pureNonSpeechFallback: string;
  /** 触发跨句字数熔断时的单句回退引导语，默认 "，详细你看屏幕。" */
  truncationSuffix: string;
}

export type StrippedCategory =
  | 'code_block'
  | 'table'
  | 'url'
  | 'file_path'
  | 'filename'
  | 'tech_id'
  | 'long_english'
  | 'markdown_symbol';

export interface SkippedSpan {
  /** 相对于当前送检片段的 UTF-16 起始偏移（供 world.ts 叠加段基址透传给 voice-sync.js） */
  start: number;
  end: number;
  kind: StrippedCategory;
  raw: string;
}

export interface SpeechSanitizeResult {
  originalText: string;
  spokenText: string;
  shouldSpeak: boolean;
  skipReason?: 'empty' | 'below_min_chars' | 'pure_technical';
  strippedCategories: StrippedCategory[];
  skippedSpans: SkippedSpan[];
  /** 是否发生了口语占位替换（如将句中路径替换为“这里”），供 world.ts 决定同步映射策略 */
  hasSemanticReplacement: boolean;
}

export const DEFAULT_ENGLISH_WHITELIST: readonly string[] = [
  'AI', 'App', 'Mac', 'macOS', 'iOS', 'iPhone', 'iPad', 'PDF', 'PPT', 'BGM',
  'QA', 'OK', 'VIP', 'WiFi', 'API', 'UI', 'UX', 'CEO', 'SOP', 'MCP',
  'TTS', 'ASR', 'CUA', 'MLX', 'GPU', 'CPU', 'OCR', 'URL', 'JSON', 'YAML',
  'HTML', 'HTTP', 'SSH', 'Git', 'PR', 'Bug', 'Log', 'MD5', 'XHS', 'QQ',
  'WAV', 'MP3', 'MP4', 'PNG', 'JPG', 'GIF', 'Gemini', 'Google', 'WeChat',
  'Clash', 'Shadowrocket', 'Satori', 'WebP', 'TUN', 'Live2D', 'OpenCode',
  'Codex', 'Coopanion', 'P0', 'P1', 'P2', 'L1',
  // 常见性能/体积单位缩写（避免误杀 TTFT / MB / GB 等）
  'TTFT', 'MB', 'GB', 'KB', 'TB', 'ms',
];

export const DEFAULT_TRUNCATION_SUFFIX_POOL: readonly string[] = [
  '，剩下的发屏幕上了哈。',
  '，后面有点长，你自己瞄一眼屏幕就行。',
  '，细节都写屏幕上了，你看看。',
  '，后面的你直接看屏幕吧。',
];

export const DEFAULT_SPEECH_SANITIZER_CONFIG: SpeechSanitizerConfig = {
  enabled: true,
  englishWhitelist: [...DEFAULT_ENGLISH_WHITELIST],
  minReadableChars: 2,
  maxStreamSpokenChars: 400,
  structuredReportMaxChars: 120,
  maxTurnSpokenChars: 800,
  softOverflowChars: 25,
  reminderMinDroppedChars: 50,
  truncationSuffixPool: [...DEFAULT_TRUNCATION_SUFFIX_POOL],
  reminderCooldownTurns: 3,
  reminderCooldownMs: 180_000,
  pureNonSpeechFallback: '',
  truncationSuffix: '，详细你看屏幕。',
};

const KNOWN_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'mp3', 'wav',
  'md', 'txt', 'json', 'jsonl', 'yaml', 'yml',
  'ts', 'tsx', 'js', 'jsx', 'cjs', 'mjs', 'py', 'sh',
  'log', 'conf', 'sgmodule', 'otf', 'ttf', 'pdf', 'csv', 'zip',
]);

const ALLOWED_TECH_DOT_NAMES = new Set([
  'node.js', 'vue.js', 'next.js', 'react.js', 'three.js',
]);

const MACOS_PATH_PREFIXES = [
  '/Users/', '/Applications/', '/Library/', '/var/', '/tmp/', '/opt/', '/etc/',
  '/System/', '/Volumes/', '/private/', '~/', './', '../',
];

const KNOWN_MACOS_MULTIWORD_TAILS = new Set([
  'support', 'project', 'drive', 'applications', 'documents', 'desktop', 'downloads',
]);

const CJK_RE = /[\u4e00-\u9fff]/;
const CJK_PUNCT_RE = /[，。！？、；：（）【】「」『』《》“”‘’]/;
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]+/gu;
const URL_RE = /https?:\/\/[^\s\u4e00-\u9fff<>（）()【】[\]「」『』"'，。！？、；：]+/g;
const BARE_DOMAIN_RE = /(?<![A-Za-z0-9_@/-])(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:com|net|org|cn|io|ai|app|dev|gov|edu|co|me|tv|cc|xyz|top|site|cloud|gg|jp|uk|de|fr)(?![A-Za-z0-9_.-])(?::\d{1,5})?(?:\/[^\s\u4e00-\u9fff<>（）()【】[\]「」『』"'，。！？、；：]*)?/gi;
const LOCALHOST_RE = /\blocalhost:\d{1,5}(?:\/[^\s\u4e00-\u9fff，。！？、；：]*)?/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5}|\/\d{1,2})?\b/g;
const FILENAME_RE = /(?<![A-Za-z0-9_/-])[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpg|jpeg|webp|gif|mp4|mp3|wav|md|txt|json|jsonl|yaml|yml|ts|tsx|js|jsx|cjs|mjs|py|sh|log|conf|sgmodule|otf|ttf|pdf|csv|zip)\b/gi;
const DOTTED_IDENT_RE = /\b[A-Za-z_][A-Za-z0-9_]{1,}\.[A-Za-z_][A-Za-z0-9_]{1,}(?:\.[A-Za-z_][A-Za-z0-9_]+)*\b/g;
const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const HEX_HASH_RE = /\b(?=[0-9a-fA-F]*[a-fA-F])(?=[0-9a-fA-F]*[0-9])[0-9a-fA-F]{7,40}\b/g;
const SNAKE_ID_RE = /\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b/g;
const ALL_CAPS_RE = /\b[A-Z][A-Z0-9]{3,}\b/g;
const CAMEL_CASE_RE = /\b(?:[a-z]+(?:[A-Z][a-z0-9]+){2,}|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+){2,})\b/g;
const LOG_LINE_RE = /\bL\d{2,6}(?:[-–—~]\d{2,6})?\b/g;
const MD_IMAGE_RE = /!\[[^\]\n]{0,200}\]\([^)\n]{1,500}\)/g;
const MD_LINK_RE = /\[([^\]\n]{1,200})\]\(([^)\n]{1,500})\)/g;
const INLINE_CODE_RE = /`([^`\n]{1,300})`/g;
const PAIRED_EMPHASIS_RE = /(\*\*|__|~~)([^\n]+?)\1/g;

interface EditSpan {
  start: number;
  end: number;
  kind: StrippedCategory;
  replacement: string;
  isSemantic?: boolean;
}

function mergeConfig(partial?: Partial<SpeechSanitizerConfig>): SpeechSanitizerConfig {
  if (!partial) return DEFAULT_SPEECH_SANITIZER_CONFIG;
  return {
    enabled: partial.enabled ?? DEFAULT_SPEECH_SANITIZER_CONFIG.enabled,
    englishWhitelist: Array.isArray(partial.englishWhitelist)
      ? partial.englishWhitelist
      : DEFAULT_SPEECH_SANITIZER_CONFIG.englishWhitelist,
    minReadableChars: typeof partial.minReadableChars === 'number' && Number.isFinite(partial.minReadableChars)
      ? Math.max(1, Math.round(partial.minReadableChars))
      : DEFAULT_SPEECH_SANITIZER_CONFIG.minReadableChars,
    maxStreamSpokenChars: typeof partial.maxStreamSpokenChars === 'number' && Number.isFinite(partial.maxStreamSpokenChars)
      ? Math.max(20, Math.min(2000, Math.round(partial.maxStreamSpokenChars)))
      : DEFAULT_SPEECH_SANITIZER_CONFIG.maxStreamSpokenChars,
    structuredReportMaxChars: typeof partial.structuredReportMaxChars === 'number' && Number.isFinite(partial.structuredReportMaxChars)
      ? (partial.structuredReportMaxChars <= 0 ? 0 : Math.max(40, Math.min(400, Math.round(partial.structuredReportMaxChars))))
      : (DEFAULT_SPEECH_SANITIZER_CONFIG.structuredReportMaxChars ?? 120),
    maxTurnSpokenChars: typeof partial.maxTurnSpokenChars === 'number' && Number.isFinite(partial.maxTurnSpokenChars)
      ? Math.max(30, Math.min(4000, Math.round(partial.maxTurnSpokenChars)))
      : (DEFAULT_SPEECH_SANITIZER_CONFIG.maxTurnSpokenChars ?? 800),
    softOverflowChars: typeof partial.softOverflowChars === 'number' && Number.isFinite(partial.softOverflowChars)
      ? Math.max(0, Math.min(80, Math.round(partial.softOverflowChars)))
      : (DEFAULT_SPEECH_SANITIZER_CONFIG.softOverflowChars ?? 25),
    reminderMinDroppedChars: typeof partial.reminderMinDroppedChars === 'number' && Number.isFinite(partial.reminderMinDroppedChars)
      ? Math.max(0, Math.min(300, Math.round(partial.reminderMinDroppedChars)))
      : (DEFAULT_SPEECH_SANITIZER_CONFIG.reminderMinDroppedChars ?? 50),
    truncationSuffixPool: Array.isArray(partial.truncationSuffixPool)
      ? partial.truncationSuffixPool.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : (DEFAULT_SPEECH_SANITIZER_CONFIG.truncationSuffixPool ?? [...DEFAULT_TRUNCATION_SUFFIX_POOL]),
    reminderCooldownTurns: typeof partial.reminderCooldownTurns === 'number' && Number.isFinite(partial.reminderCooldownTurns)
      ? Math.max(0, Math.min(20, Math.round(partial.reminderCooldownTurns)))
      : (DEFAULT_SPEECH_SANITIZER_CONFIG.reminderCooldownTurns ?? 3),
    reminderCooldownMs: typeof partial.reminderCooldownMs === 'number' && Number.isFinite(partial.reminderCooldownMs)
      ? Math.max(0, Math.min(3_600_000, Math.round(partial.reminderCooldownMs)))
      : (DEFAULT_SPEECH_SANITIZER_CONFIG.reminderCooldownMs ?? 180_000),
    pureNonSpeechFallback: typeof partial.pureNonSpeechFallback === 'string'
      ? partial.pureNonSpeechFallback
      : DEFAULT_SPEECH_SANITIZER_CONFIG.pureNonSpeechFallback,
    truncationSuffix: typeof partial.truncationSuffix === 'string'
      ? partial.truncationSuffix
      : DEFAULT_SPEECH_SANITIZER_CONFIG.truncationSuffix,
  };
}

class SpanTracker {
  private readonly claimed: Uint8Array;
  readonly edits: EditSpan[] = [];

  constructor(private readonly text: string) {
    this.claimed = new Uint8Array(text.length);
  }

  isRangeFree(start: number, end: number): boolean {
    if (start < 0 || end > this.text.length || start >= end) return false;
    for (let i = start; i < end; i++) {
      if (this.claimed[i]) return false;
    }
    return true;
  }

  claim(start: number, end: number, kind: StrippedCategory, replacement = '', isSemantic = false): boolean {
    if (!this.isRangeFree(start, end)) return false;
    for (let i = start; i < end; i++) this.claimed[i] = 1;
    this.edits.push({ start, end, kind, replacement, isSemantic });
    return true;
  }
}

function scanFencedCodeBlocks(text: string, tracker: SpanTracker): void {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const open = text.indexOf('```', i);
    if (open < 0) break;
    // Consume opening fence ticks (>= 3) and match exact fenceLen on close
    // so back-to-back code fences without a newline cannot invert state.
    let afterOpen = open + 3;
    while (afterOpen < n && text[afterOpen] === '`') afterOpen++;
    const fenceLen = afterOpen - open;
    const closeToken = '`'.repeat(fenceLen);
    const close = text.indexOf(closeToken, afterOpen);
    let end: number;
    if (close >= 0) {
      end = close + fenceLen;
    } else {
      // Unclosed streaming tail: consume to end
      end = n;
    }
    tracker.claim(open, end, 'code_block', ' ');
    i = end;
  }
}

function isTableSeparatorLine(trimmed: string): boolean {
  if (!trimmed.includes('-') || !trimmed.includes('|')) return false;
  return /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(trimmed);
}

function isTableRowLine(trimmed: string): boolean {
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return false;
  // Must have at least 2 pipes
  return trimmed.indexOf('|', 1) > 0;
}

function scanMarkdownTables(text: string, tracker: SpanTracker): void {
  const lines: Array<{ start: number; end: number; trimmed: string }> = [];
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl + 1;
    const rawLine = nl < 0 ? text.slice(pos) : text.slice(pos, nl);
    lines.push({ start: pos, end, trimmed: rawLine.trim() });
    if (nl < 0) break;
    pos = nl + 1;
  }

  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx]!;
    if (!tracker.isRangeFree(line.start, Math.max(line.start + 1, line.end))) {
      idx++;
      continue;
    }
    if (isTableRowLine(line.trimmed) || isTableSeparatorLine(line.trimmed)) {
      let endIdx = idx;
      let hasSep = isTableSeparatorLine(line.trimmed);
      while (endIdx + 1 < lines.length) {
        const next = lines[endIdx + 1]!;
        if (isTableRowLine(next.trimmed) || isTableSeparatorLine(next.trimmed)) {
          if (isTableSeparatorLine(next.trimmed)) hasSep = true;
          endIdx++;
        } else {
          break;
        }
      }
      const count = endIdx - idx + 1;
      if (hasSep || count >= 2) {
        const blockStart = lines[idx]!.start;
        const blockEnd = lines[endIdx]!.end;
        const beforeTable = text.slice(Math.max(0, blockStart - 12), blockStart).trimEnd();
        const needsTableCue = /(?:看下面|看下|看看|下面)[：:]?$/.test(beforeTable) && !/表/.test(beforeTable);
        tracker.claim(blockStart, blockEnd, 'table', needsTableCue ? '这个表格。' : ' ', needsTableCue);
      }
      idx = endIdx + 1;
      continue;
    }
    idx++;
  }
}

function scanLayer1Markdown(text: string, tracker: SpanTracker, whitelist: Set<string>): void {
  scanFencedCodeBlocks(text, tracker);
  scanMarkdownTables(text, tracker);

  // Markdown images: ![alt](url)
  MD_IMAGE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MD_IMAGE_RE.exec(text)) !== null) {
    tracker.claim(m.index, m.index + m[0].length, 'markdown_symbol', '');
  }

  // Markdown links: [title](url) -> keep title, strip `[` and `](url)`
  MD_LINK_RE.lastIndex = 0;
  while ((m = MD_LINK_RE.exec(text)) !== null) {
    const fullStart = m.index;
    const title = m[1]!;
    const fullEnd = fullStart + m[0].length;
    if (!tracker.isRangeFree(fullStart, fullEnd)) continue;
    tracker.claim(fullStart, fullStart + 1, 'markdown_symbol', '');
    tracker.claim(fullStart + 1 + title.length, fullEnd, 'url', '');
  }

  // Line-start markdown markers (#, >, - [ ], bullets)
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(pos, lineEnd);
    const prefixMatch = line.match(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+\[[ xX]\]\s*|[-*+]\s+)/);
    if (prefixMatch && prefixMatch[0].length > 0) {
      tracker.claim(pos, pos + prefixMatch[0].length, 'markdown_symbol', '');
    }
    if (nl < 0) break;
    pos = nl + 1;
  }

  // Inline backticks: strip backtick delimiters; inner text is preserved if pure Chinese/whitelist,
  // otherwise scanned by Layer 2 entities.
  INLINE_CODE_RE.lastIndex = 0;
  while ((m = INLINE_CODE_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (!tracker.isRangeFree(start, end)) continue;
    const inner = m[1]!.trim();
    const isShortChinese = inner.length > 0 && inner.length <= 20 && CJK_RE.test(inner) && !/[A-Za-z_/.:\\]/.test(inner);
    const isWhitelistWord = whitelist.has(inner.toLowerCase());
    // Strip the two backticks regardless; if short Chinese or whitelist, leave inner untouched;
    // otherwise Layer 2 will scan the inner text as entities.
    tracker.claim(start, start + 1, 'markdown_symbol', '');
    tracker.claim(end - 1, end, 'markdown_symbol', '');
    void isShortChinese;
    void isWhitelistWord;
  }

  // Paired emphasis (**text**, __text__, ~~text~~) without touching single `_`
  PAIRED_EMPHASIS_RE.lastIndex = 0;
  while ((m = PAIRED_EMPHASIS_RE.exec(text)) !== null) {
    const markerLen = m[1]!.length;
    const start = m.index;
    const end = start + m[0].length;
    if (!tracker.isRangeFree(start, end)) continue;
    tracker.claim(start, start + markerLen, 'markdown_symbol', '');
    tracker.claim(end - markerLen, end, 'markdown_symbol', '');
  }

  // Emoji & pictographs
  EMOJI_RE.lastIndex = 0;
  while ((m = EMOJI_RE.exec(text)) !== null) {
    tracker.claim(m.index, m.index + m[0].length, 'markdown_symbol', '');
  }
}

function isAsciiPathChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  // A-Z, a-z, 0-9, . _ - / ~ \ @ + %
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === '.' || ch === '_' || ch === '-' || ch === '/' || ch === '~' ||
    ch === '\\' || ch === '@' || ch === '+' || ch === '%'
  );
}

function hasKnownExtension(segment: string): boolean {
  const dot = segment.lastIndexOf('.');
  if (dot <= 0 || dot === segment.length - 1) return false;
  const ext = segment.slice(dot + 1).toLowerCase();
  return KNOWN_EXTENSIONS.has(ext);
}

/**
 * 线性复杂度路径扫描器：支持含空格的 macOS 绝对/相对路径与 Windows 路径。
 * 遇到空格时向前探测：仅当后续片段包含 `/`、已知扩展名或 macOS 常见多词目录尾时才继续吞并。
 */
function scanFilePaths(text: string, tracker: SpanTracker): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  const n = text.length;
  let i = 0;

  while (i < n) {
    let matchedPrefixLen = 0;
    const prev = i > 0 ? text[i - 1]! : '';
    const validBoundary = !prev || !/[A-Za-z0-9_/.:]/.test(prev);

    if (validBoundary) {
      for (const prefix of MACOS_PATH_PREFIXES) {
        if (text.startsWith(prefix, i)) {
          matchedPrefixLen = prefix.length;
          break;
        }
      }
      if (!matchedPrefixLen && i + 2 < n && /[A-Za-z]/.test(text[i]!) && text[i + 1] === ':' && text[i + 2] === '\\') {
        matchedPrefixLen = 3;
      }
    }

    if (!matchedPrefixLen) {
      i++;
      continue;
    }

    const start = i;
    let cur = i + matchedPrefixLen;

    while (cur < n) {
      const ch = text[cur]!;
      if (isAsciiPathChar(ch)) {
        cur++;
        continue;
      }
      // Allow CJK characters inside a path segment ONLY if followed by `/` or a known extension before punctuation/newline
      if (CJK_RE.test(ch)) {
        let probe = cur;
        let hasSlashOrExt = false;
        while (probe < n) {
          const pc = text[probe]!;
          if (pc === '\n' || pc === '\r' || CJK_PUNCT_RE.test(pc) || /\s/.test(pc)) break;
          if (pc === '/' || pc === '\\') {
            hasSlashOrExt = true;
            break;
          }
          probe++;
        }
        if (!hasSlashOrExt && probe > cur) {
          const seg = text.slice(cur, probe);
          if (hasKnownExtension(seg)) hasSlashOrExt = true;
        }
        if (hasSlashOrExt) {
          cur++;
          continue;
        }
        break;
      }
      // Space lookahead for macOS paths with spaces (e.g. "Application Support", "Default Project", "Google Drive", "Coopanion 备份/...")
      if (ch === ' ') {
        let probe = cur + 1;
        while (probe < n && text[probe] === ' ') probe++;
        const segStart = probe;
        let sawSlash = false;
        while (probe < n) {
          const pc = text[probe]!;
          if (pc === '\n' || pc === '\r' || CJK_PUNCT_RE.test(pc) || /\s/.test(pc)) break;
          if (pc === '/' || pc === '\\') {
            sawSlash = true;
            break;
          }
          if (!isAsciiPathChar(pc) && !CJK_RE.test(pc)) break;
          probe++;
        }
        const candidate = text.slice(segStart, probe);
        const shouldContinue =
          candidate.length > 0 &&
          (sawSlash ||
            hasKnownExtension(candidate) ||
            KNOWN_MACOS_MULTIWORD_TAILS.has(candidate.toLowerCase()));
        if (shouldContinue) {
          cur = sawSlash ? probe + 1 : probe;
          continue;
        }
        break;
      }
      break;
    }

    // Trim trailing ASCII punctuation that is not part of a path
    while (cur > start + matchedPrefixLen && /[.,;:!?)}\]'"]/.test(text[cur - 1]!)) {
      cur--;
    }

    if (cur > start + matchedPrefixLen && tracker.isRangeFree(start, cur)) {
      found.push({ start, end: cur });
      i = cur;
    } else {
      i += matchedPrefixLen;
    }
  }
  return found;
}

/**
 * 上下文感知防语病替换：
 * - 处于冒号后或枚举顿号序列中 -> 直接删除（由 Layer 3 消去悬空冒号与顿号）；
 * - 夹在中文主干句中 -> 向前探测 2-6 字，已有位置/路径名词时替换为“这里”避免“路径在这个路径”病句。
 */
function contextualReplacement(
  text: string,
  start: number,
  end: number,
  kind: 'file_path' | 'filename' | 'url',
  allEntityRanges: ReadonlyArray<{ start: number; end: number }>,
): { replacement: string; isSemantic: boolean } {
  // Inspect non-space char immediately before start
  let prevIdx = start - 1;
  while (prevIdx >= 0 && text[prevIdx] === ' ') prevIdx--;
  const prevChar = prevIdx >= 0 ? text[prevIdx]! : '';

  // Inspect non-space char immediately after end
  let nextIdx = end;
  while (nextIdx < text.length && text[nextIdx] === ' ') nextIdx++;
  const nextChar = nextIdx < text.length ? text[nextIdx]! : '';

  // Case 1: After colon or inside a `、` enumeration -> delete directly
  if (prevChar === ':' || prevChar === '：' || prevChar === '、') {
    return { replacement: '', isSemantic: false };
  }
  if (nextChar === '、') {
    // Check if another entity immediately follows `、`
    let afterDunhao = nextIdx + 1;
    while (afterDunhao < text.length && text[afterDunhao] === ' ') afterDunhao++;
    if (allEntityRanges.some((r) => r.start === afterDunhao)) {
      return { replacement: '', isSemantic: false };
    }
  }

  // Case 2: Embedded inside Chinese prose (Chinese context before AND something meaningful before/after)
  const beforeSlice = text.slice(Math.max(0, start - 10), start).trimEnd();
  const afterSlice = text.slice(end, Math.min(text.length, end + 10)).trimStart();
  const hasCjkBefore = CJK_RE.test(beforeSlice);
  const hasTailAfter = afterSlice.length > 0 && (CJK_RE.test(afterSlice) || /^[，。！？；,!?]/.test(afterSlice));

  if (!hasCjkBefore || !hasTailAfter) {
    return { replacement: '', isSemantic: false };
  }

  // Check if preceding context already contains location/path/link noun
  if (/(?:路径|位置|目录|文件夹|链接|网址|地址|后台|源码|代码|放到了|存在|位于|在)$/.test(beforeSlice)) {
    if (kind === 'file_path') return { replacement: '这里', isSemantic: true };
    if (kind === 'url') return { replacement: '这里', isSemantic: true };
    if (kind === 'filename') {
      if (/(?:在|放到了|位于)$/.test(beforeSlice)) return { replacement: '这里', isSemantic: true };
      return { replacement: '这个', isSemantic: true };
    }
  }

  if (/(?:文件|图片|照片|报告|脚本|配置)(?:在|为|是)?$/.test(beforeSlice)) {
    return { replacement: '这个', isSemantic: true };
  }

  if (/(?:打开|查看|见|点开|点击|访问)$/.test(beforeSlice)) {
    if (kind === 'file_path') return { replacement: '这个路径', isSemantic: true };
    if (kind === 'filename') return { replacement: '这个文件', isSemantic: true };
    if (kind === 'url') return { replacement: '这个链接', isSemantic: true };
  }

  return { replacement: '', isSemantic: false };
}

function scanLayer2Entities(text: string, tracker: SpanTracker, whitelist: Set<string>): void {
  // Collect candidate URLs, file paths, and filenames first so contextualReplacement knows about enumerations
  const entityCandidates: Array<{ start: number; end: number; kind: 'url' | 'file_path' | 'filename' }> = [];

  // 1. URLs, bare/wildcard domains, localhost:port, IPv4
  for (const re of [URL_RE, LOCALHOST_RE, IPV4_RE, BARE_DOMAIN_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      let end = m.index + m[0].length;
      while (end > m.index && /[.,;:!?)]/.test(text[end - 1]!)) end--;
      const overlaps = entityCandidates.some((e) => !(end <= e.start || m!.index >= e.end));
      if (!overlaps && tracker.isRangeFree(m.index, end)) {
        entityCandidates.push({ start: m.index, end, kind: 'url' });
      }
    }
  }

  // 2. macOS / Unix / Windows File paths
  for (const fp of scanFilePaths(text, tracker)) {
    const overlapsUrl = entityCandidates.some((e) => !(fp.end <= e.start || fp.start >= e.end));
    if (!overlapsUrl) {
      entityCandidates.push({ start: fp.start, end: fp.end, kind: 'file_path' });
    }
  }

  // 3. Filenames (all lengths, except Node.js / Vue.js / Next.js / React.js / Three.js)
  FILENAME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILENAME_RE.exec(text)) !== null) {
    const raw = m[0];
    if (ALLOWED_TECH_DOT_NAMES.has(raw.toLowerCase())) continue;
    const start = m.index;
    const end = start + raw.length;
    if (!tracker.isRangeFree(start, end)) continue;
    const overlaps = entityCandidates.some((e) => !(end <= e.start || start >= e.end));
    if (!overlaps) {
      entityCandidates.push({ start, end, kind: 'filename' });
    }
  }

  entityCandidates.sort((a, b) => a.start - b.start);

  // Claim URLs, file paths, filenames with contextual replacement
  for (const item of entityCandidates) {
    if (!tracker.isRangeFree(item.start, item.end)) continue;
    const { replacement, isSemantic } = contextualReplacement(
      text,
      item.start,
      item.end,
      item.kind,
      entityCandidates,
    );
    tracker.claim(item.start, item.end, item.kind, replacement, isSemantic);
  }

  // 4. Technical IDs: UUID, strict Hex Hash, snake_case, dotted property access, ALL_CAPS >= 4, CamelCase >= 12, Log line refs
  for (const re of [UUID_RE, HEX_HASH_RE, SNAKE_ID_RE, LOG_LINE_RE, DOTTED_IDENT_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const raw = m[0];
      if (whitelist.has(raw.toLowerCase()) || ALLOWED_TECH_DOT_NAMES.has(raw.toLowerCase())) continue;
      let replacement = '';
      let isSemantic = false;
      if (re === SNAKE_ID_RE) {
        const beforeSlice = text.slice(Math.max(0, m.index - 8), m.index).trimEnd();
        const afterSlice = text.slice(m.index + raw.length, Math.min(text.length, m.index + raw.length + 6)).trimStart();
        if (
          /(?:没有|没|缺|缺少|少了|跑|调用|调|用|使用|报)$/.test(beforeSlice)
          && (!afterSlice || /^[，。！？；,!?\u4e00-\u9fff]/.test(afterSlice))
        ) {
          replacement = '那个工具';
          isSemantic = true;
        }
      }
      tracker.claim(m.index, m.index + raw.length, 'tech_id', replacement, isSemantic);
    }
  }

  ALL_CAPS_RE.lastIndex = 0;
  while ((m = ALL_CAPS_RE.exec(text)) !== null) {
    const raw = m[0];
    if (whitelist.has(raw.toLowerCase())) continue;
    // Skip pure digits (regex already starts with A-Z)
    const rep = contextualQuotedSearchReplacement(text, m.index, m.index + raw.length);
    tracker.claim(m.index, m.index + raw.length, 'tech_id', rep.replacement, rep.isSemantic);
  }

  CAMEL_CASE_RE.lastIndex = 0;
  while ((m = CAMEL_CASE_RE.exec(text)) !== null) {
    const raw = m[0];
    if (raw.length < 12 || whitelist.has(raw.toLowerCase())) continue;
    const rep = contextualQuotedSearchReplacement(text, m.index, m.index + raw.length);
    tracker.claim(m.index, m.index + raw.length, 'tech_id', rep.replacement, rep.isSemantic);
  }

  // 5. Non-whitelist English: >= 3 consecutive non-whitelist words, OR single non-whitelist word >= 10 chars
  scanNonWhitelistEnglish(text, tracker, whitelist);
}

function scanNonWhitelistEnglish(text: string, tracker: SpanTracker, whitelist: Set<string>): void {
  const wordRe = /[A-Za-z]+(?:[-'][A-Za-z]+)*/g;
  const words: Array<{ start: number; end: number; raw: string; allowed: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (!tracker.isRangeFree(start, end)) continue;
    const lower = m[0].toLowerCase();
    // Also protect tech dot names like Node.js (the "Node" and "js" parts)
    const allowed = whitelist.has(lower) || isPartOfAllowedDotName(text, start, end);
    words.push({ start, end, raw: m[0], allowed });
  }

  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (w.allowed) {
      idx++;
      continue;
    }
    // Check for consecutive non-whitelist words separated only by spaces/hyphens
    let runEnd = idx;
    while (runEnd + 1 < words.length) {
      const cur = words[runEnd]!;
      const next = words[runEnd + 1]!;
      if (next.allowed) break;
      const between = text.slice(cur.end, next.start);
      if (/^[ \t]+$/.test(between)) {
        runEnd++;
      } else {
        break;
      }
    }
    const count = runEnd - idx + 1;
    if (count >= 2) {
      let alphaLen = 0;
      for (let k = idx; k <= runEnd; k++) alphaLen += words[k]!.raw.length;
      if (count >= 3 || alphaLen >= 7) {
        const spanStart = words[idx]!.start;
        const spanEnd = words[runEnd]!.end;
        const locRep = contextualLocationReplacement(text, spanStart, spanEnd);
        tracker.claim(spanStart, spanEnd, 'long_english', locRep.replacement, locRep.isSemantic);
        idx = runEnd + 1;
        continue;
      }
    }
    // Single word >= 10 chars
    if (w.raw.length >= 10) {
      const locRep = contextualLocationReplacement(text, w.start, w.end);
      tracker.claim(w.start, w.end, 'long_english', locRep.replacement, locRep.isSemantic);
    }
    idx++;
  }
}

function contextualQuotedSearchReplacement(
  text: string,
  start: number,
  end: number,
): { replacement: string; isSemantic: boolean } {
  const beforeQuoted = text.slice(Math.max(0, start - 8), start).trimEnd();
  const afterQuoted = text.slice(end, Math.min(text.length, end + 4)).trimStart();
  if (/(?:搜|查|找)了?\s*[“"'「『‘]$/.test(beforeQuoted) && /^[”"'」』’]/.test(afterQuoted)) {
    return { replacement: '那个词', isSemantic: true };
  }
  return { replacement: '', isSemantic: false };
}

function contextualLocationReplacement(
  text: string,
  start: number,
  end: number,
): { replacement: string; isSemantic: boolean } {
  const beforeSlice = text.slice(Math.max(0, start - 4), start).trimEnd();
  const afterSlice = text.slice(end, Math.min(text.length, end + 4)).trimStart();
  if (/(?:在|进|到|从)$/.test(beforeSlice) && /^(?:里|中|下|面|边|里面|下面|底下)/.test(afterSlice)) {
    return { replacement: '那边', isSemantic: true };
  }
  return contextualQuotedSearchReplacement(text, start, end);
}

function isPartOfAllowedDotName(text: string, start: number, end: number): boolean {
  // Check `<word>.js` or `Node.<js>`
  for (const name of ALLOWED_TECH_DOT_NAMES) {
    const len = name.length;
    if (start + len <= text.length && text.slice(start, start + len).toLowerCase() === name) return true;
    if (end - len >= 0 && text.slice(end - len, end).toLowerCase() === name) return true;
  }
  return false;
}

const CLAUSE_KV_RE = /(?:^|[\s，,；;：:(（])[A-Za-z_][A-Za-z0-9_.-]{1,40}\s*=\s*(?:[A-Za-z0-9_./+:-]+|"[^"]*"|'[^']*')/;
const CLAUSE_CONST_PLUS_RE = /\b[A-Z][A-Z0-9_]{2,}\s*\+\s*[A-Z][A-Z0-9_]{2,}\b/;
const CLAUSE_EN_SUBJECT_STATUS_RE = /^(?:[\s]*)(?:[a-z][A-Za-z0-9_.-]{2,})\s*(?:是空数组|为空|空|是\s*\+|为\s*(?:true|false|null|ok|direct|proxy)|跟[^，。！？；\n]{1,16}(?:一样|一致))/i;
const CLAUSE_LEADING_MODIFIER_RE = /^(\s*(?:整体|目前|现在|另外|结果|不过|此外|其中|总体))(?=\s*[A-Za-z_])/;
const CLAUSE_ACTION_URL_RE = /(?:打开|查看|见|点开|点击|访问|地址|链接|探针|还有)/;

interface ClauseSlice {
  start: number;
  end: number;
  sepEnd: number;
  raw: string;
  dropped: boolean;
  dropKind: StrippedCategory;
  keptPrefixLen: number;
}

/**
 * v2.1 子句级技术静音器：按 `，。！？；\n` 切分子句，对命中 `key=value`、常量组合、
 * 英文技术字段主语状态、非括号纯技术网址行或高技术密度子句整段静音，并支持保留前导短中文修饰语平滑拼接。
 */
function scanClauseTechnicalDropper(text: string, tracker: SpanTracker, whitelist: Set<string>): void {
  const clauses: ClauseSlice[] = [];
  let start = 0;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i]!;
    if (ch === '，' || ch === '。' || ch === '！' || ch === '？' || ch === '；' || ch === '\n') {
      clauses.push({ start, end: i, sepEnd: i + 1, raw: text.slice(start, i), dropped: false, dropKind: 'tech_id', keptPrefixLen: 0 });
      start = i + 1;
    }
  }
  if (start < n) {
    clauses.push({ start, end: n, sepEnd: n, raw: text.slice(start, n), dropped: false, dropKind: 'tech_id', keptPrefixLen: 0 });
  }

  const isParenWrappedDomainOnly = (clause: string): boolean => {
    let stripped = '';
    let i = 0;
    const len = clause.length;
    while (i < len) {
      const ch = clause[i];
      if (ch === '(' || ch === '（') {
        let close = -1;
        for (let j = i + 1; j < len; j++) {
          if (clause[j] === ')' || clause[j] === '）') {
            close = j;
            break;
          }
        }
        if (close > i) {
          const inner = clause.slice(i + 1, close);
          BARE_DOMAIN_RE.lastIndex = 0;
          URL_RE.lastIndex = 0;
          if (URL_RE.test(inner) || BARE_DOMAIN_RE.test(inner)) {
            i = close + 1;
            continue;
          }
        }
      }
      stripped += ch;
      i++;
    }
    BARE_DOMAIN_RE.lastIndex = 0;
    URL_RE.lastIndex = 0;
    return !BARE_DOMAIN_RE.test(stripped) && !URL_RE.test(stripped);
  };

  for (const c of clauses) {
    if (c.end <= c.start) continue;
    if (!tracker.isRangeFree(c.start, c.end)) continue;
    const raw = c.raw;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    let drop = false;
    let kind: StrippedCategory = 'tech_id';

    // Rule 2: key=value assignments, constant + constant combos, or English tech field as subject
    if (CLAUSE_KV_RE.test(trimmed) || CLAUSE_CONST_PLUS_RE.test(trimmed) || CLAUSE_EN_SUBJECT_STATUS_RE.test(trimmed)) {
      drop = true;
      kind = 'tech_id';
    }

    // Rule 1: Bare domain / URL technical status clauses (preserve parenthesized domains like #2 & action-verb prose like C2/U2)
    if (!drop) {
      BARE_DOMAIN_RE.lastIndex = 0;
      URL_RE.lastIndex = 0;
      const hasBareDomain = BARE_DOMAIN_RE.test(trimmed);
      const hasUrl = URL_RE.test(trimmed);
      if ((hasBareDomain || hasUrl) && !isParenWrappedDomainOnly(trimmed) && !CLAUSE_ACTION_URL_RE.test(trimmed)) {
        const withoutUrls = trimmed.replace(URL_RE, '').replace(BARE_DOMAIN_RE, '');
        const cjkCount = (withoutUrls.match(/[\u4e00-\u9fff]/g) ?? []).length;
        if (/^(?:https?:\/\/|\*\.|[A-Za-z0-9-]+\.[A-Za-z0-9.-]+)/.test(trimmed) || cjkCount < 4) {
          drop = true;
          kind = 'url';
        }
      }
    }

    // Rule 4: High non-whitelist English + tech operator density (>30%) with low CJK prose
    // Skip clauses containing file paths so Layer 2 contextual replacement ("源码在这里") stays intact.
    if (!drop && !MACOS_PATH_PREFIXES.some((p) => trimmed.includes(p)) && !/[A-Za-z]:\\/.test(trimmed)) {
      const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
      const words = trimmed.match(/[A-Za-z][A-Za-z0-9_.-]*/g) ?? [];
      let nonWhiteChars = 0;
      for (const w of words) {
        if (!whitelist.has(w.toLowerCase()) && !ALLOWED_TECH_DOT_NAMES.has(w.toLowerCase())) {
          nonWhiteChars += w.length;
        }
      }
      const opCount = (trimmed.match(/[=+_]/g) ?? []).length;
      const visible = trimmed.replace(/\s+/g, '').length;
      if (visible > 0 && cjkCount < 4 && (nonWhiteChars + opCount) / visible > 0.3 && (nonWhiteChars >= 8 || opCount >= 1)) {
        drop = true;
        kind = 'long_english';
      }
    }

    if (drop) {
      c.dropped = true;
      c.dropKind = kind;
      const leadMatch = raw.match(CLAUSE_LEADING_MODIFIER_RE);
      if (leadMatch && leadMatch[1]) {
        c.keptPrefixLen = leadMatch[1].length;
      }
    }
  }

  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i]!;
    if (!c.dropped) continue;
    const hasValidAfter = clauses.slice(i + 1).some((later) => !later.dropped && later.raw.trim().length > 0);
    const claimStart = c.keptPrefixLen > 0 && hasValidAfter ? c.start + c.keptPrefixLen : c.start;
    const claimEnd = hasValidAfter ? c.sepEnd : c.end;
    if (claimEnd > claimStart) {
      tracker.claim(claimStart, claimEnd, c.dropKind, '');
    }
  }
}

function repairPunctuation(raw: string): string {
  let s = raw;

  // 0. Remove stray residual technical operators (e.g. `= true`, `= + `, `=L1`)
  s = s.replace(/\s*=\s*(?:true|false|null|undefined|direct|proxy|ok|L\d)\b/gi, '');
  s = s.replace(/(?:^|[，。！？；,\s])[=+]+\s*(?=[，。！？；,\s]|$)/g, (m) => (/[，。！？；,]/.test(m[0] ?? '') ? m[0]! : ''));
  s = s.replace(/[=+]+\s*(?=[，。！？；,]|$)/g, '');

  // 1. Remove stray bare markdown symbols (not touching single `_` only if it survived, wait: single `_` in snake_case already stripped)
  s = s.replace(/[*`~|]+/g, ' ');
  // 1b. Convert em-dashes (`——` / `—`) and repeated hyphens (`--`) into natural spoken commas
  s = s.replace(/\s*(?:——+|—+|-{2,})\s*/g, '，');

  // 2. Fix duplicate "这里 里" / "那边 里" from "放到了 <path> 里" / "在 <long_english> 里"
  s = s.replace(/这里\s*里(?=[，。！？；.!?\s]|$)/g, '这里');
  s = s.replace(/那边\s*里(?=[，。！？；.!?\s]|$)/g, '那边');

  // 3. Recursively remove empty paired brackets / quotes
  for (let pass = 0; pass < 4; pass++) {
    const next = s.replace(/(?:\(\s*\)|（\s*）|【\s*】|\[\s*\]|“\s*”|‘\s*’|「\s*」|『\s*』|《\s*》)/g, '');
    if (next === s) break;
    s = next;
  }

  // 4. Collapse orphaned enumerations like "：、、，" or "、 和 ，"
  s = s.replace(/、[\s、]+/g, '、');
  s = s.replace(/([：:，,。！？；;])\s*、+/g, '$1');
  s = s.replace(/、+\s*([，,。！？；;])/g, '$1');
  // Clean orphaned conjunctions when list items around them were stripped (e.g. "检查了 、 和 ，另外")
  s = s.replace(/([：:，,。！？；;\s]|^)(?:、\s*)?(?:和|与)\s*(?=[，,。！？；;]|$)/g, '$1');
  s = s.replace(/、\s*(?:和|与)\s*(?=[，,。！？；;]|$)/g, '');
  s = s.replace(/([：:，,。！？；;])\s*、+/g, '$1');
  s = s.replace(/、+\s*([，,。！？；;])/g, '$1');
  // Clean leading/trailing dangling `、`
  s = s.replace(/^\s*、+\s*/, '').replace(/\s*、+\s*$/, '');

  // 5. Dangling colons (e.g. "文件夹在这儿：" -> "文件夹在这儿。", "里面三张：，都已经过审了" -> "里面三张，都已经过审了")
  s = s.replace(/[:：]\s*(这个表格)/g, '$1');
  s = s.replace(/[:：]\s*([，。！？；,!?])/g, '$1');
  s = s.replace(/[:：]\s*$/g, '。');

  // 6. Collapse repeated punctuation
  s = s.replace(/[，,]{2,}/g, '，');
  s = s.replace(/[。]{2,}/g, '。');
  s = s.replace(/[！!]{2,}/g, '！');
  s = s.replace(/[？?]{2,}/g, '？');
  s = s.replace(/([，。！？；])\s*[，、；]+/g, '$1');

  // 7. Normalize whitespace: keep spaces around ASCII words/numbers, remove stray spaces between CJK chars & CJK punct
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, '$1$2');
  s = s.replace(/([\u4e00-\u9fff])\s+([，。！？、；：（）【】「」『』])/g, '$1$2');
  s = s.replace(/([，。！？、；：（）【】「」『』])\s+([\u4e00-\u9fff])/g, '$1$2');

  // 8. Trim leading stray punctuation
  s = s.replace(/^[，,、；;：:\s]+/, '').trim();
  return s;
}

function countReadableChars(spoken: string): number {
  let count = 0;
  for (const ch of spoken) {
    if (CJK_RE.test(ch) || /[A-Za-z0-9]/.test(ch)) count++;
  }
  return count;
}

/**
 * 主清洗入口：无副作用纯函数。
 */
export function sanitizeForTts(
  text: string,
  config?: Partial<SpeechSanitizerConfig>,
): SpeechSanitizeResult {
  const cfg = mergeConfig(config);
  const originalText = typeof text === 'string' ? text : '';

  if (!originalText.trim()) {
    return {
      originalText,
      spokenText: '',
      shouldSpeak: false,
      skipReason: 'empty',
      strippedCategories: [],
      skippedSpans: [],
      hasSemanticReplacement: false,
    };
  }

  if (!cfg.enabled) {
    const trimmed = originalText.trim();
    return {
      originalText,
      spokenText: trimmed,
      shouldSpeak: trimmed.length > 0,
      strippedCategories: [],
      skippedSpans: [],
      hasSemanticReplacement: false,
    };
  }

  const whitelist = new Set(cfg.englishWhitelist.map((w) => w.toLowerCase()));
  const tracker = new SpanTracker(originalText);

  // Layer 1: Structure stripping
  scanLayer1Markdown(originalText, tracker, whitelist);

  // Layer 1.5 (v2.1): Clause-level technical dropper (eliminates key=value / URL status / English-subject residue)
  scanClauseTechnicalDropper(originalText, tracker, whitelist);

  // Layer 2: Precision entity scanning & contextual replacement
  scanLayer2Entities(originalText, tracker, whitelist);

  // Sort edits in ascending order and assemble intermediate string
  const edits = tracker.edits.sort((a, b) => a.start - b.start || a.end - b.end);
  const skippedSpans: SkippedSpan[] = [];
  const categorySet = new Set<StrippedCategory>();
  let hasSemanticReplacement = false;

  let rebuilt = '';
  let cursor = 0;
  let prevRemovedEmpty = false;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    const between = originalText.slice(cursor, edit.start);
    const currRemovedEmpty = edit.replacement === '' && edit.kind !== 'markdown_symbol';
    if (prevRemovedEmpty && currRemovedEmpty && /^[\s、]*(?:和|与)[\s、]*$/.test(between)) {
      // Collapse orphaned conjunction left between two stripped technical entities
    } else {
      rebuilt += between;
    }
    rebuilt += edit.replacement;
    cursor = edit.end;
    prevRemovedEmpty = currRemovedEmpty;
    if (edit.isSemantic) hasSemanticReplacement = true;
    categorySet.add(edit.kind);
    skippedSpans.push({
      start: edit.start,
      end: edit.end,
      kind: edit.kind,
      raw: originalText.slice(edit.start, edit.end),
    });
  }
  rebuilt += originalText.slice(cursor);

  // Layer 3: Punctuation repair & dangling cleanup
  const spokenText = repairPunctuation(rebuilt);
  const strippedCategories = [...categorySet];

  // Layer 4: Gate decision
  if (!spokenText) {
    return {
      originalText,
      spokenText: '',
      shouldSpeak: false,
      skipReason: strippedCategories.length > 0 ? 'pure_technical' : 'empty',
      strippedCategories,
      skippedSpans,
      hasSemanticReplacement,
    };
  }

  const readable = countReadableChars(spokenText);
  const isPureShortCjk = strippedCategories.length === 0 && CJK_RE.test(spokenText);
  if (readable < cfg.minReadableChars && !isPureShortCjk) {
    return {
      originalText,
      spokenText: '',
      shouldSpeak: false,
      skipReason: strippedCategories.length > 0 ? 'pure_technical' : 'below_min_chars',
      strippedCategories,
      skippedSpans,
      hasSemanticReplacement,
    };
  }

  return {
    originalText,
    spokenText,
    shouldSpeak: true,
    strippedCategories,
    skippedSpans,
    hasSemanticReplacement,
  };
}

/**
 * 检测文本是否包含结构化长报告/多条清单信号（Markdown 标题、表格、代码块、多条列表项、多项加粗小标题等）。
 * 普通口语长叙述（无标题/列表/多加粗标签）返回 false，保留完整 maxStreamSpokenChars（400 字）。
 */
export function detectStructuredReportSignal(text: string): boolean {
  if (!text) return false;
  if (/(?:^|\n)\s*#{1,6}\s+\S/.test(text)) return true;
  if (text.includes('```') || /(?:^|\n)\s*\|[^|\n]+\|/.test(text)) return true;
  const listItems = text.match(/(?:^|\n)\s*(?:\d+[.、)]|[-•*+])\s+\S/g);
  if (listItems && listItems.length >= 2) return true;
  if (/(?:^|\n)\s*(?:\d+[.、)]|[-•*+])\s+\*\*[^\n*]{1,32}\*\*/.test(text)) return true;
  const boldSpans = text.match(/\*\*[^\n*]{1,40}\*\*/g);
  if (boldSpans && boldSpans.length >= 2) return true;
  return false;
}

/**
 * 便捷封装：返回带基址偏移的 skippedSpans（兼容 streamvoice/clean.ts）。
 */
export function extractCleanSpans(
  text: string,
  baseOffset = 0,
  config?: Partial<SpeechSanitizerConfig>,
): SpeechSanitizeResult {
  const res = sanitizeForTts(text, config);
  if (baseOffset === 0 || res.skippedSpans.length === 0) return res;
  return {
    ...res,
    skippedSpans: res.skippedSpans.map((span) => ({
      ...span,
      start: baseOffset + span.start,
      end: baseOffset + span.end,
    })),
  };
}
