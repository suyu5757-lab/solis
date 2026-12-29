/**
 * WeChat Complex Social Event Analyzer (P1.5 / W4-2, W6-1):
 * - Parses pat/tickle system notices and tracks burst counts in a 60s window
 * - Extracts quoted reply context (`quotedText` / `quotedSender`)
 * - Detects message recall/revoke notices so superseded commands are invalidated
 * - Tags inbound media (image, voice, file, emoji) with actionable metadata
 */
import type { WeChatInboundMessage } from './policy.ts';

export type WeChatStructuredEventKind =
  | 'text'
  | 'image'
  | 'voice'
  | 'file'
  | 'emoji'
  | 'pat'
  | 'quote'
  | 'recall'
  | 'system';

export interface WeChatMediaMeta {
  kind: 'image' | 'voice' | 'file' | 'emoji';
  serverId?: string;
  localId?: string;
  fileName?: string;
  mime?: string;
  durationSec?: number;
  md5?: string;
  emojiCdnUrl?: string;
  emojiEncryptUrl?: string;
  emojiAesKey?: string;
}

function extractXmlAttr(xml: string, attr: string): string | undefined {
  const re = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = xml.match(re);
  const raw = (match?.[1] ?? match?.[2] ?? '').trim();
  if (!raw) return undefined;
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export interface WeChatParsedEvent {
  kind: WeChatStructuredEventKind;
  chatId: string;
  senderId: string;
  senderName?: string;
  isGroup: boolean;
  /** Pat/tickle metadata when kind === 'pat'. */
  pat?: {
    actor: string;
    target?: string;
    countInWindow: number;
    isBurst: boolean;
  };
  /** Quote/reply metadata when kind === 'quote'. */
  quote?: {
    quotedText: string;
    quotedSender?: string;
    replyText: string;
  };
  /** Recall metadata when kind === 'recall'. */
  recall?: {
    actor: string;
    recalledMsgId?: string;
    noticeText: string;
  };
  /** Media attachment metadata when inbound message carries non-text media. */
  media?: WeChatMediaMeta;
  /** Human-readable annotation prepended/appended when pushing to the agent bus. */
  annotation?: string;
}

const PAT_PATTERNS = [
  /["“]([^"”]+)["”]\s*拍了拍\s*["“]?([^"”\s]+)?["”]?/,
  /(.+?)\s*拍了拍\s*(我|你|.+)/,
  /tickled\s+(.+)/i,
  /patted\s+(.+)/i,
];

const RECALL_PATTERNS = [
  /["“]([^"”]+)["”]\s*撤回了一条消息/,
  /(.+?)\s*撤回了一条消息/,
  /recalled a message/i,
  /revoked a message/i,
];

const QUOTE_SEPARATOR_PATTERNS = [
  /^「([^」]+?)[：:]\s*([\s\S]+?)」\s*[-—]{2,}\s*([\s\S]+)$/,
  /^\[引用\s*([^\]]*)\]\s*([\s\S]+?)\n+([\s\S]+)$/,
];

const PAT_WINDOW_MS = 60_000;
const RECALL_HISTORY_LIMIT = 100;

export function detectMediaKindFromText(text: string, rawMsgType?: string | number): WeChatMediaMeta['kind'] | null {
  const typeStr = String(rawMsgType ?? '').toLowerCase();
  const trimmed = text.trim();
  if (typeStr === '3' || typeStr === 'image' || typeStr === 'img') return 'image';
  if (typeStr === '34' || typeStr === 'voice' || typeStr === 'audio') return 'voice';
  if (typeStr === '47' || typeStr === 'emoji' || typeStr === 'sticker' || typeStr === 'emoticon') return 'emoji';

  // msgType=49 (appmsg) carries quotes, merged forwards, links, mini-programs, files, and custom emojis
  if (typeStr === '49' || typeStr === 'app') {
    if (/<type>\s*8\s*<\/type>/i.test(trimmed) || /<emoticonmd5\b/i.test(trimmed)) return 'emoji';
    if (/^\[(?:合并转发聊天记录|分享链接|小程序|卡片消息)/.test(trimmed)) return null;
    if (/<refermsg\b/i.test(trimmed) || /<type>\s*(?:57|19|5|4|33|36)\s*<\/type>/i.test(trimmed)) return null;
    if (/^\[(?:文件|file|附件|文档)(?:[:：\s]|])?/i.test(trimmed) || /<type>\s*6\s*<\/type>/i.test(trimmed)) return 'file';
    return /<appmsg\b/i.test(trimmed) ? 'file' : null;
  }
  if (typeStr === 'file' || typeStr === 'document') return 'file';

  if (/^\[(?:语音|voice|audio)(?:[:：\s]|])?/i.test(trimmed) || /<voicemsg\b/i.test(trimmed)) return 'voice';
  if (/^\[(?:图片|image|photo)(?:[:：\s]|])?/i.test(trimmed) || /<img\b[^>]*aeskey=/i.test(trimmed)) return 'image';
  if (/^\[(?:动画表情|表情|表情包|sticker|emoji)(?:[:：\s]|])?/i.test(trimmed) || /<emoji\b/i.test(trimmed) || /<emoticonmd5\b/i.test(trimmed)) return 'emoji';
  const isRichTextAppMsg = /<refermsg\b/i.test(trimmed)
    || (/<appmsg\b/i.test(trimmed) && /<type>\s*(?:57|19|5|4|33|36|8)\s*<\/type>/i.test(trimmed));
  if (!isRichTextAppMsg && (/^\[(?:文件|file|附件|文档)(?:[:：\s]|])?/i.test(trimmed) || /<appmsg\b/i.test(trimmed))) return 'file';
  return null;
}

/**
 * Strips any residual raw WeChat XML (`<?xml`, `<msg>`, `<img .../>`, `<emoji .../>`, `<appmsg>...</appmsg>`)
 * before text enters LLM context, replacing each XML payload with a concise placeholder while preserving
 * surrounding natural text and hydrated visual descriptions.
 */
export function stripRawWeChatXmlForContext(text: string): string {
  if (!text) return '';
  if (!/(?:<\?xml|<msg\b|<img\b|<emoji\b|<appmsg\b|<voicemsg\b|<videomsg\b)/i.test(text)) {
    return text;
  }
  const placeholderFor = (block: string): string => {
    if (/<emoji\b|<emoticonmd5\b/i.test(block)) return '[表情包消息]';
    if (/<img\b/i.test(block)) return '[图片消息]';
    if (/<voicemsg\b/i.test(block)) return '[语音消息]';
    if (/<videomsg\b/i.test(block)) return '[视频消息]';
    if (/<appmsg\b/i.test(block)) {
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      const rawTitle = titleMatch?.[1]?.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').trim() ?? '';
      return rawTitle ? `[卡片消息: ${rawTitle.slice(0, 80)}]` : '[卡片消息]';
    }
    return '[富媒体消息]';
  };
  let cleaned = text.replace(/<\?xml[\s\S]*?<\/msg>/gi, (m) => placeholderFor(m));
  cleaned = cleaned.replace(/<msg\b[\s\S]*?<\/msg>/gi, (m) => placeholderFor(m));
  cleaned = cleaned.replace(/<appmsg\b[\s\S]*?<\/appmsg>/gi, (m) => placeholderFor(m));
  cleaned = cleaned.replace(/<(?:img|emoji|voicemsg|videomsg)\b[^>]*\/?>/gi, (m) => placeholderFor(m));
  // Catch truncated XML blocks whose closing tag was cut off by upstream length limits
  if (/<\?xml\b|<msg\b|<appmsg\b/i.test(cleaned)) {
    cleaned = cleaned.replace(/(?:<\?xml\b|<msg\b|<appmsg\b)[\s\S]*$/i, (m) => placeholderFor(m));
  }
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

export class WeChatEventAnalyzer {
  private readonly patTimestamps = new Map<string, number[]>();
  private readonly recentRecalls: Array<{ chatId: string; senderId: string; msgId?: string; ts: number }> = [];

  analyze(msg: WeChatInboundMessage, now = msg.timestamp ?? Date.now(), record = true): WeChatParsedEvent {
    const text = msg.text.trim();
    const base = {
      chatId: msg.chatId,
      senderId: msg.senderId,
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      isGroup: msg.isGroup,
    };

    // 1. Recall / revoke detection
    if (msg.msgType === 'recall' || RECALL_PATTERNS.some((re) => re.test(text))) {
      let actor = msg.senderName || msg.senderId || '对方';
      for (const re of RECALL_PATTERNS) {
        const m = text.match(re);
        if (m?.[1]) {
          actor = m[1].trim();
          break;
        }
      }
      if (record) this.recordRecall(msg.chatId, msg.senderId, msg.recalledMsgId || msg.msgId, now);
      return {
        ...base,
        kind: 'recall',
        recall: {
          actor,
          ...(msg.recalledMsgId || msg.msgId ? { recalledMsgId: msg.recalledMsgId || msg.msgId } : {}),
          noticeText: text,
        },
        annotation: `[撤回事件] ${actor} 撤回了一条消息，请作废其刚发出的未执行旧指令，以最新消息为准。`,
      };
    }

    // 2. Pat / tickle detection
    if (msg.msgType === 'pat' || PAT_PATTERNS.some((re) => re.test(text))) {
      let actor = msg.senderName || msg.senderId || '对方';
      let target: string | undefined;
      for (const re of PAT_PATTERNS) {
        const m = text.match(re);
        if (m) {
          if (m[1]) actor = m[1].trim();
          if (m[2]) target = m[2].trim();
          break;
        }
      }
      const key = `${msg.chatId}:${msg.senderId || actor}`;
      const countInWindow = record ? this.recordPat(key, now) : (this.patTimestamps.get(key)?.length ?? 0) + 1;
      const isBurst = countInWindow >= 3;
      const annotation = isBurst
        ? `[拍一拍连击 · 1分钟内第 ${countInWindow} 次] ${actor} 连续拍了拍你，可以自然傲娇/调侃回应，不要机械复读。`
        : `[拍一拍 · 第 ${countInWindow} 次] ${actor} 拍了拍你，可轻快自然回应或视情况简短互动。`;
      return {
        ...base,
        kind: 'pat',
        pat: {
          actor,
          ...(target ? { target } : {}),
          countInWindow,
          isBurst,
        },
        annotation,
      };
    }

    // 3. Quoted reply detection
    if (msg.quotedText?.trim()) {
      const quotedText = msg.quotedText.trim();
      const quotedSender = msg.quotedSender?.trim() || undefined;
      return {
        ...base,
        kind: 'quote',
        quote: {
          quotedText,
          ...(quotedSender ? { quotedSender } : {}),
          replyText: text,
        },
        annotation: `[引用回复 · 原文${quotedSender ? `(${quotedSender})` : ''}：「${quotedText.slice(0, 160)}」]`,
      };
    }
    for (const re of QUOTE_SEPARATOR_PATTERNS) {
      const m = text.match(re);
      if (m) {
        const quotedSender = m[1]?.trim() || undefined;
        const quotedText = (m[2] ?? '').trim();
        const replyText = (m[3] ?? '').trim();
        if (quotedText && replyText) {
          return {
            ...base,
            kind: 'quote',
            quote: {
              quotedText,
              ...(quotedSender ? { quotedSender } : {}),
              replyText,
            },
            annotation: `[引用回复 · 原文${quotedSender ? `(${quotedSender})` : ''}：「${quotedText.slice(0, 160)}」]`,
          };
        }
      }
    }

    // 4. Non-text media (voice, image, file, emoji)
    const mediaKind = detectMediaKindFromText(text, msg.msgType);
    if (mediaKind) {
      const xmlMd5 = mediaKind === 'emoji' || mediaKind === 'image'
        ? (extractXmlAttr(text, 'md5')
          ?? text.match(/<emoticonmd5>\s*([a-fA-F0-9]{16,64})\s*<\/emoticonmd5>/i)?.[1])
        : undefined;
      const emojiCdnUrl = mediaKind === 'emoji' ? extractXmlAttr(text, 'cdnurl') : undefined;
      const emojiEncryptUrl = mediaKind === 'emoji' ? extractXmlAttr(text, 'encrypturl') : undefined;
      const emojiAesKey = mediaKind === 'emoji' ? extractXmlAttr(text, 'aeskey') : undefined;
      const media: WeChatMediaMeta = {
        kind: mediaKind,
        ...(msg.serverId || msg.msgId ? { serverId: msg.serverId || msg.msgId } : {}),
        ...(msg.localId ? { localId: msg.localId } : {}),
        ...(msg.mediaMd5 || xmlMd5 ? { md5: msg.mediaMd5 || xmlMd5 } : {}),
        ...(msg.fileName ? { fileName: msg.fileName } : {}),
        ...(emojiCdnUrl ? { emojiCdnUrl } : {}),
        ...(emojiEncryptUrl ? { emojiEncryptUrl } : {}),
        ...(emojiAesKey ? { emojiAesKey } : {}),
      };
      let annotation: string;
      if (mediaKind === 'voice') {
        annotation = media.serverId
          ? `[语音消息 server_id=${media.serverId}] 可调用 wechat_transcribe_audio 转写为文字后回复。`
          : '[语音消息] 请先通过 wechat_history 获取 server_id 后调用 wechat_transcribe_audio 转写。';
      } else if (mediaKind === 'image') {
        annotation = media.serverId
          ? `[图片消息 server_id=${media.serverId}] 可调用 wechat_get_image 解密查看原图内容。`
          : '[图片消息] 可调用 wechat_history(include_images=true) 或 wechat_get_image 查看内容。';
      } else if (mediaKind === 'emoji') {
        annotation = '[表情包消息] 结合对话上下文理解对方情绪与玩梗意图。';
      } else {
        annotation = `[文件消息${media.fileName ? `：${media.fileName}` : ''}] 如需总结文件内容，请先核验本地解密落盘路径并提炼要点。`;
      }
      return {
        ...base,
        kind: mediaKind,
        media,
        annotation,
      };
    }

    return {
      ...base,
      kind: 'text',
    };
  }

  hasRecentRecall(chatId: string, withinMs = 30_000, now = Date.now()): boolean {
    const cutoff = now - withinMs;
    return this.recentRecalls.some((item) => item.chatId === chatId && item.ts >= cutoff);
  }

  private recordPat(key: string, now: number): number {
    const list = this.patTimestamps.get(key) ?? [];
    const cutoff = now - PAT_WINDOW_MS;
    const pruned = list.filter((ts) => ts >= cutoff);
    pruned.push(now);
    this.patTimestamps.set(key, pruned);
    return pruned.length;
  }

  private recordRecall(chatId: string, senderId: string, msgId: string | undefined, ts: number): void {
    this.recentRecalls.push({ chatId, senderId, ...(msgId ? { msgId } : {}), ts });
    if (this.recentRecalls.length > RECALL_HISTORY_LIMIT) {
      this.recentRecalls.shift();
    }
  }
}
