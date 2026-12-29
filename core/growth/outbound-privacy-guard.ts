/**
 * Unified Outbound Privacy Guard (`outbound-privacy-guard.ts`):
 * Protects the owner's high-certainty personal information and local credentials from leaking
 * to external surfaces (WeChat groups/non-owner chats, Douyin/XHS public posts & comments,
 * outbound search queries, and shared self-growth artifacts).
 *
 * Intentionally tuned to high-certainty patterns only (phone, email, ID card, wxid, @chatroom,
 * local filesystem paths, API keys/tokens) so everyday conversation and content browsing
 * are never disrupted by false positives.
 */

export type OutboundPrivacyViolationCode =
  | 'wxid'
  | 'chatroom'
  | 'phone'
  | 'email'
  | 'id_card'
  | 'local_path'
  | 'credential'
  | 'owner_address'
  | 'custom_term';

export interface OutboundPrivacyViolation {
  code: OutboundPrivacyViolationCode;
  label: string;
}

export interface OutboundPrivacyCheckOptions {
  /** Block private owner-only forms of address ("哥"/"主人") in group chats or public comments. */
  forbidOwnerAddress?: boolean;
  /** Optional user-defined sensitive terms to block on external surfaces. */
  customBlockedTerms?: readonly string[];
}

export interface OutboundPrivacyCheckResult {
  safe: boolean;
  violations: OutboundPrivacyViolation[];
}

export interface OutboundSanitizeResult {
  text: string;
  redacted: boolean;
  codes: OutboundPrivacyViolationCode[];
}

interface PrivacyRule {
  code: OutboundPrivacyViolationCode;
  label: string;
  re: RegExp;
  placeholder: string;
}

const HIGH_CERTAINTY_PRIVACY_RULES: readonly PrivacyRule[] = [
  {
    code: 'wxid',
    label: '微信内部 wxid 标识',
    re: /\bwxid_[a-zA-Z0-9_-]{3,64}\b/gi,
    placeholder: '<REDACTED_WXID>',
  },
  {
    code: 'chatroom',
    label: '微信群聊 @chatroom 标识',
    re: /\b[a-zA-Z0-9_-]{6,}@chatroom\b/gi,
    placeholder: '<REDACTED_CHATROOM>',
  },
  {
    code: 'phone',
    label: '中国大陆 11 位手机号',
    re: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    placeholder: '<REDACTED_PHONE>',
  },
  {
    code: 'email',
    label: '电子邮箱地址',
    re: /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g,
    placeholder: '<REDACTED_EMAIL>',
  },
  {
    code: 'id_card',
    label: '18 位身份证号',
    re: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    placeholder: '<REDACTED_ID>',
  },
  {
    code: 'local_path',
    label: '本机绝对文件路径',
    re: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s'"，。；;]+/g,
    placeholder: '<REDACTED_PATH>',
  },
  {
    code: 'credential',
    label: '密钥/Token/凭证信息',
    re: /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}|(?:api[_-]?key|access[_-]?token|secret|password|cookie)\s*[:=]\s*\S{6,})/gi,
    placeholder: '<REDACTED_SECRET>',
  },
];

const PUBLIC_FORBIDDEN_OWNER_ADDRESS_RE = /(?:^|[\s，,。!！?？])(?:哥|主人)(?:$|[\s，,。!！?？啊呀嘛呢吧])/;

/**
 * Checks whether outbound text contains high-certainty personal privacy or credential leaks.
 * Used as a hard block gate before public posts, comments, or non-owner WeChat messages.
 */
export function checkOutboundPrivacy(
  text: string,
  opts?: OutboundPrivacyCheckOptions,
): OutboundPrivacyCheckResult {
  const raw = String(text ?? '');
  if (!raw.trim()) return { safe: true, violations: [] };

  const violations: OutboundPrivacyViolation[] = [];
  const seen = new Set<string>();

  for (const rule of HIGH_CERTAINTY_PRIVACY_RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(raw)) {
      rule.re.lastIndex = 0;
      if (!seen.has(rule.code)) {
        seen.add(rule.code);
        violations.push({ code: rule.code, label: rule.label });
      }
    }
  }

  if (opts?.forbidOwnerAddress && PUBLIC_FORBIDDEN_OWNER_ADDRESS_RE.test(raw)) {
    violations.push({ code: 'owner_address', label: '群聊/公网禁用主人专属称呼（哥/主人）' });
  }

  if (opts?.customBlockedTerms?.length) {
    const lower = raw.toLowerCase();
    for (const term of opts.customBlockedTerms) {
      const clean = term.trim();
      if (clean.length < 2) continue;
      if (lower.includes(clean.toLowerCase())) {
        violations.push({ code: 'custom_term', label: `自定义隐私词「${clean.slice(0, 12)}」` });
        break;
      }
    }
  }

  return { safe: violations.length === 0, violations };
}

/**
 * Deterministically redacts high-certainty privacy tokens (used for outbound search queries
 * and self-growth artifacts so normal text passes smoothly without false blocking).
 */
export function sanitizeOutboundText(text: string, maxChars?: number): OutboundSanitizeResult {
  let out = String(text ?? '');
  const codes: OutboundPrivacyViolationCode[] = [];

  for (const rule of HIGH_CERTAINTY_PRIVACY_RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(out)) {
      rule.re.lastIndex = 0;
      out = out.replace(rule.re, rule.placeholder);
      codes.push(rule.code);
    }
  }

  const trimmed = out.replace(/\s+/g, ' ').trim();
  const bounded = typeof maxChars === 'number' && maxChars > 0 ? trimmed.slice(0, maxChars) : trimmed;
  return {
    text: bounded,
    redacted: codes.length > 0,
    codes,
  };
}
