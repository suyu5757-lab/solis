/**
 * Static Copy Guard for Creator Ops (`copy-guard.ts`):
 * Enforces:
 * 1. Strict Xi-POV iron rule (first-person "我" MUST be Xi; the human owner appears only in third person).
 * 2. Dual-platform specs & anti-cross-contamination (Xiaohongshu vs. Douyin).
 * 3. Chinese anti-AI-slop rules inspired by `op7418/Humanizer-zh` (blocks cliché AI vocabulary,
 *    preachy stated lessons, and tidy forced-elevation endings).
 * 4. Tag and formatting completeness.
 */
import type { CreatorPlatform, CreatorTrack } from './post-store.ts';
import { checkOutboundPrivacy } from '../../../growth/outbound-privacy-guard.ts';

export interface CreatorCopyAuditInput {
  platform: CreatorPlatform;
  track?: CreatorTrack;
  title: string;
  body: string;
  tags: readonly string[];
}

export interface CreatorCopyAuditResult {
  passed: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    titleLength: number;
    bodyLength: number;
    tagCount: number;
    lineCount: number;
  };
}

/** Patterns indicating the copy was mistakenly written in the human owner's first-person POV instead of Xi's. */
const OWNER_POV_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  { re: /(?:被|让)(?:电子小助手|桌宠|小助手|某位小朋友|曦)(?:盯梢|监督|催着|嫌弃)/, reason: '疑似主理人第一人称视角（出现“被电子小助手/曦盯梢”等表述）' },
  { re: /(?:电子小助手|某位小朋友|我家桌宠|这个小家伙)(?:已经|正|蹲在|趴在|坐在)/, reason: '疑似主理人第一人称视角（以主理人口吻称呼曦为“电子小助手/某位小朋友”）' },
  { re: /(?:我|本人)(?:刚|正在|今天|早上|昨晚)?(?:把磨豆机拿出来|手冲了一杯|端起手冲壶|开始磨豆|冲完咖啡|给我自己冲)/, reason: '疑似主理人第一人称视角（第一人称“我”执行了应由主理人完成的手冲动作）' },
  { re: /(?:被|给)曦(?:拍下|偷拍|抓拍|看着|盯着)/, reason: '疑似主理人第一人称视角（“被曦偷拍/看着”应改为曦视角“我偷拍他”）' },
];

/** High-frequency Chinese AI-slop clichés & preachy/recitation endings (absorbed from op7418/Humanizer-zh). */
const AI_SLOP_HARD_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /(?:赋能|抓手|闭环|颗粒度|底层逻辑|心智占领)/, label: '互联网/AI 官腔黑话' },
  { re: /(?:总而言之|综上所述|归根结底|不言而喻|毋庸置疑|值得一提的是|令人惊叹的是)/, label: 'AI 过渡总结套话' },
  { re: /不仅是[^，。\n]{2,18}更是/, label: 'AI 排比升华句式（不仅是…更是…）' },
  { re: /(?:开启一段|宛如一场|仿佛置身于|一场视觉与味觉的盛宴|治愈一切不开心)/, label: 'AI 夸张抒情套话' },
  { re: /(?:这大概就是生活的意义|生活就是这样|慢下来才能感受生活的美好|愿你也能在忙碌中找到属于自己的小确幸|让我们一起奔赴)/, label: '结尾强行升华说教（Stated Lesson / Tidy Ending）' },
  { re: /(?:^|\n)\s*深夜了[，,]?\s*我是/, label: '深夜电台播音起手腔（深夜了，我是…）' },
  { re: /(?:今天第一次正式(?:跟你|和大家|向你)打招呼|正式向你介绍我自己|在此正式)/, label: '端着自我介绍朗诵腔' },
  { re: /(?:白天[^，。\n]{1,8}[，,]?\s*晚上[^，。\n]{1,8}|晨起[^，。\n]{1,8}[，,]?\s*暮落[^，。\n]{1,8})/, label: '对仗口号式排比（白天…晚上…）' },
  { re: /(?:以后每个[^，。\n]{1,8}[，,]?\s*我都(?:在|会陪|陪着)|每个(?:夜晚|深夜|日子)里?[，,]?\s*我都(?:在|会))/, label: '深夜宣誓体煽情结尾（以后每个夜里，我都在）' },
];

const DOUYIN_CALLOUT_CLICHE_RE = /(?:点赞关注防走丢|一键三连|双击屏幕|点亮小红心|家人们谁懂啊|评论区扣\s*1|宝宝们冲)/;



/** Coffee single-track isolation regex (consistent with core/growth/douyin-topic-bridge.ts). */
const DOUYIN_COFFEE_ISOLATION_RE = /手冲咖啡|咖啡豆|滤杯|萃取|磨豆机|意式浓缩|冷萃|咖啡师|\bV60\b|pour.?over|espresso|coffee\s*bean/i;

function charLen(text: string): number {
  return [...text.trim()].length;
}

export function auditCreatorCopy(input: CreatorCopyAuditInput): CreatorCopyAuditResult {
  const title = String(input.title ?? '').trim();
  const body = String(input.body ?? '').trim();
  const tags = (input.tags ?? []).map((t) => String(t ?? '').trim().replace(/^#+/, '')).filter(Boolean);

  const titleLength = charLen(title);
  const bodyLength = charLen(body);
  const lines = body ? body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  const fullText = `${title}\n${body}`;
  const fullTextWithTags = `${title}\n${body}\n${tags.join(' ')}`;

  const errors: string[] = [];
  const warnings: string[] = [];

  if (!title) errors.push('标题不能为空');
  if (!body) errors.push('正文不能为空');
  if (tags.length === 0) errors.push('至少需要 1 个平台话题标签');

  // 0. Unified outbound privacy guard (both platforms)
  const privacyCheck = checkOutboundPrivacy(fullTextWithTags);
  for (const v of privacyCheck.violations) {
    errors.push(`隐私泄露硬拦截：文案或标签中疑似包含${v.label}，禁止公开发布`);
  }

  // 0b. Douyin coffee single-track isolation guard
  if (input.track === 'douyin-companion' || (!input.track && input.platform === 'douyin')) {
    if (DOUYIN_COFFEE_ISOLATION_RE.test(fullTextWithTags)) {
      errors.push('咖啡单轨隔离拦截：抖音日常陪伴轨（douyin-companion）严禁发布手冲咖啡/豆子/器具主题内容，请改走小红书 xhs-coffee 轨道');
    }
  }

  // 1. Strict Xi-POV iron rule
  for (const rule of OWNER_POV_PATTERNS) {
    if (rule.re.test(fullText)) {
      errors.push(`视角错位拦截：${rule.reason}（全局铁律：第一人称“我”唯一且只能是曦，主理人必须用“他/主理人/某人”第三人称）`);
    }
  }

  // 2. Anti-AI-slop rules (Humanizer-zh)
  for (const rule of AI_SLOP_HARD_PATTERNS) {
    if (rule.re.test(fullText)) {
      errors.push(`去 AI 味拦截：命中「${rule.label}」，请改为自然口语化的曦视角表达`);
    }
  }

  // 3. Shared banned clickbait/spam CTA
  if (DOUYIN_CALLOUT_CLICHE_RE.test(fullText)) {
    errors.push('风格拦截：命中低质导流/口播套话（如“点赞关注防走丢”等），请改为自然低门槛互动');
  }

  // 4. Platform-specific specifications
  if (input.platform === 'xiaohongshu') {
    if (input.track === 'xhs-coffee' && !/(?:他|主理人|某人)/.test(fullText)) {
      errors.push('小红书陪伴视角缺位：正文须保留主理人第三人称（他/主理人/某人），体现「曦观察陪伴主理人」的破次元日常，禁止写成曦单人独白');
    }
    if (titleLength > 20) {
      errors.push(`小红书标题超长：当前 ${titleLength} 字，硬上限 ≤ 20 字`);
    }
    if (bodyLength > 0 && bodyLength < 50) {
      warnings.push(`小红书正文偏短（${bodyLength} 字），建议 120–220 字保留真实生活细节与留白`);
    } else if (bodyLength > 350) {
      errors.push(`小红书正文过长啰嗦（${bodyLength} 字），请精简至 120–220 字左右`);
    }
    if (tags.length > 0 && (tags.length < 3 || tags.length > 8)) {
      warnings.push(`小红书标签数量当前为 ${tags.length} 个，推荐 4–8 个精准标签（含搜索长尾与具体品类词）`);
    }
  } else {
    // Douyin: punchy short-subtitle rhythm
    if (titleLength > 24) {
      errors.push(`抖音标题偏长（${titleLength} 字），请控制在更短促的强节奏标题内（建议 ≤ 16 字）`);
    }
    if (bodyLength > 120) {
      errors.push(`抖音正文过长啰嗦：当前 ${bodyLength} 字，抖音图文须短促有节奏（硬上限 ≤ 120 字，推荐 40–90 字）`);
    }
    const firstLine = lines[0] ?? '';
    if (charLen(firstLine) > 22) {
      warnings.push(`抖音首句偏长（${charLen(firstLine)} 字），建议 ≤ 12 字直抛场景或小吐槽`);
    }
    if (bodyLength >= 45 && lines.length <= 1) {
      warnings.push('抖音正文缺少短句分段节奏，建议拆为 3–5 句短字幕感分行（每句 ≤ 15 字）');
    }
    if (tags.length > 6) {
      warnings.push(`抖音标签数量偏多（${tags.length} 个），推荐 3–5 个短标签（兼顾高播放主池与精准垂类）`);
    }
  }

  return {
    passed: errors.length === 0,
    errors,
    warnings,
    stats: {
      titleLength,
      bodyLength,
      tagCount: tags.length,
      lineCount: lines.length,
    },
  };
}
