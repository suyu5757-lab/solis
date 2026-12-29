/**
 * 三层导演级流式情感注入核心模块：
 * 1. 行内语气导演标记 `<tone: ...>` / `<语气: ...>`（主通道，与视觉 `mood` 正交解耦）
 * 2. 表情 `mood` + 句末标点多维合成（兜底通道，平述句与 `neutral` 不强行加戏）
 * 3. 稳定门禁（纯动作词过滤、Qwen3-TTS 伪代码键值剥离与长度截断）
 */

/** 允许 `<tone: ...>` 内部最多 64 字符；普通 `<action>` 保持 32 字符上限。 */
export const TONE_MARKER_MAX = 64;

/** 透传给 Qwen3-TTS 的 `instruct` 最大长度（容纳情绪描述与语气词表演锚点）。 */
export const VOICE_INSTRUCT_MAX = 100;

const TONE_PREFIX_RE = /^\s*(?:tone|语气)\s*[:：]\s*(.+)$/i;
const TONE_HEADER_RE = /^\s*(?:tone|语气)\s*[:：]\s*\S/i;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;
const PSEUDO_KV_RE = /\b(?:tempo|pitch|speed|rate|volume|energy|intensity|emotion|style|tone|bpm)\s*[:=]\s*[^\s,，;；]+/gi;
const LONE_METRIC_RE = /(?:^|[\s,，;；])(?:[+-]?\d+(?:\.\d+)?(?:%|x|Hz|dB))(?=$|[\s,，;；])/gi;
const MULTI_SEP_RE = /[,，;；]{2,}/g;

/** 非情绪纯动作词集合：出现时绝不覆盖上一句的语音情绪。 */
export const NON_EMOTION_MARKERS: ReadonlySet<string> = new Set([
  'stand', 'walk', 'run', 'jump', 'hop', 'spin', 'dance', 'wave', 'nod', 'shake',
  'stretch', 'sit', 'lie', 'sleep', 'look', 'point', 'shiver', 'cheer', 'dizzy', 'yawn',
  'knock', 'peek', 'turn', 'idle', 'bounce', 'pat', 'hug', 'clap',
  '站立', '站', '走路', '走', '跑', '奔跑', '跳', '跳跃', '蹦', '点头', '摇头',
  '挥手', '招手', '坐下', '坐', '躺下', '躺', '睡觉', '睡', '伸懒腰', '转圈',
  '跳舞', '看', '张望', '指', '发抖', '欢呼', '晕', '眩晕', '打哈欠', '敲屏幕', '拍手',
]);

const NEUTRAL_MOODS: ReadonlySet<string> = new Set([
  'neutral', 'normal', 'default', 'calm', 'plain', '平静', '平常', '普通', '中性', '正常',
]);

/** 第 2.5 层原生情感引擎底色（仅在无显式 `<tone>` 且无有效强情绪 `mood` 时兜底，绝不覆盖显式中性 `<tone>`，且不碰 pitch/volume）。 */
export interface BaselineVoiceMood {
  mood: string;
  instruct?: string;
  speedDelta?: number;
  intensity?: number;
  sharpTongue?: boolean;
  source?: string;
}

export interface ResolvedVoiceEmotion {
  instruct?: string;
  speedDelta: number;
  strongEmotion: boolean;
  /** `warm`（温柔安慰）与 `high`（炸毛暴躁/得意/强语气词）走 0.82 释放档，其余情绪沿用默认 0.74 档。 */
  samplingProfile?: 'default' | 'warm' | 'high';
  source: 'tone' | 'mood' | 'baseline' | 'none';
}

/** 判断括号内文是否为 `<tone: ...>` / `<语气: ...>` 语气导演标记。 */
export function isToneMarkerText(inner: string): boolean {
  return TONE_HEADER_RE.test(inner);
}

/** 清洗透传给 Qwen3-TTS 的 `instruct`：去控制字符、剥离键值伪代码并截断至 ≤ 60 字。 */
export function sanitizeVoiceInstruct(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(PSEUDO_KV_RE, ' ')
    .replace(LONE_METRIC_RE, ' ')
    .replace(MULTI_SEP_RE, '，')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,，;；:：、\-]+|[\s,，;；:：、\-]+$/g, '')
    .trim();
  if (!cleaned) return undefined;
  if (!/[\p{L}\p{Script=Han}]/u.test(cleaned)) return undefined;
  if (cleaned.length > VOICE_INSTRUCT_MAX) {
    cleaned = cleaned.slice(0, VOICE_INSTRUCT_MAX).replace(/[\s,，;；:：、\-]+$/g, '').trim();
  }
  return cleaned || undefined;
}

/** 解析 `<tone: ...>` / `<语气: ...>` 括号内文，返回清洗后的导演词；非 tone 标记返回 null。 */
export function parseToneMarker(inner: string): string | null {
  const m = TONE_PREFIX_RE.exec(inner);
  if (!m) return null;
  const cleaned = sanitizeVoiceInstruct(m[1]);
  return cleaned ?? null;
}

function splitMarkerTokens(marker: string): string[] {
  return marker
    .split(/[,，、;；\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** 判断标记是否为有效情绪/表情词（排除纯动作词、空值与 tone 标记）。 */
export function isEmotionMood(marker: string): boolean {
  const trimmed = marker.trim();
  if (!trimmed || isToneMarkerText(trimmed)) return false;
  const tokens = splitMarkerTokens(trimmed);
  if (tokens.length === 0) return false;
  return tokens.some((tok) => !NON_EMOTION_MARKERS.has(tok.toLowerCase()) && !NON_EMOTION_MARKERS.has(tok));
}

function extractEmotionToken(marker: string | undefined): string | null {
  if (!marker) return null;
  const trimmed = marker.trim();
  if (!trimmed || isToneMarkerText(trimmed)) return null;
  for (const tok of splitMarkerTokens(trimmed)) {
    const low = tok.toLowerCase();
    if (NON_EMOTION_MARKERS.has(low) || NON_EMOTION_MARKERS.has(tok)) continue;
    return tok;
  }
  return null;
}

type MoodBucket =
  | 'happy'
  | 'angry'
  | 'furious'
  | 'shy'
  | 'sad'
  | 'cry'
  | 'surprised'
  | 'sleepy'
  | 'love'
  | 'smug'
  | 'pout'
  | 'worried'
  | 'flustered'
  | 'scared'
  | 'excited'
  | 'confused'
  | 'thinking'
  | 'determined'
  | 'wink'
  | 'tease'
  | 'deadpan'
  | 'bored';

const MOOD_ALIASES: ReadonlyArray<[MoodBucket, readonly string[]]> = [
  ['happy', ['happy', 'smile', 'joy', 'hopeful', '开心', '高兴', '微笑', '愉快', '喜悦', '乐呵', '期待']],
  ['furious', ['furious', 'rage', '炸毛', '暴怒', '大怒', '气炸']],
  ['angry', ['angry', 'mad', 'annoyed', '生气', '愤怒', '气鼓鼓', '恼火', '烦躁']],
  ['shy', ['shy', 'blush', 'embarrassed', '害羞', '脸红', '不好意思', '羞涩']],
  ['cry', ['cry', 'crying', 'tear', 'wronged', '哭', '哭唧唧', '委屈', '哽咽', '想哭']],
  ['sad', ['sad', 'down', 'upset', 'hurt', 'lonely', '难过', '伤心', '失落', '沮丧', '低落', '遗憾', '孤单', '痛处']],
  ['surprised', ['surprised', 'shock', 'shocked', '惊讶', '吃惊', '震惊', '意外']],
  ['sleepy', ['sleepy', 'tired', 'drowsy', '困', '犯困', '想睡', '困倦', '迷糊', '累']],
  ['love', ['love', 'affection', 'cozy', 'grateful', '喜欢', '心动', '撒娇', '贴贴', '爱你', '温柔', '感动']],
  ['smug', ['smug', 'proud', '得意', '骄傲', '自豪', '臭屁', '神气']],
  ['pout', ['pout', 'tsundere', 'sulky', 'jealous', '鼓腮', '赌气', '傲娇', '不服气', '哼', '吃醋']],
  ['worried', ['worried', 'concern', 'anxious', '担心', '心疼', '关切', '担忧']],
  ['flustered', ['flustered', 'panic', 'awkward', '慌张', '手忙脚乱', '窘迫', '慌乱', '别扭']],
  ['scared', ['scared', 'afraid', 'fear', '害怕', '吓一跳', '惊恐']],
  ['excited', ['excited', 'thrilled', '兴奋', '激动', '雀跃', '超开心']],
  ['confused', ['confused', 'puzzled', '疑惑', '困惑', '奇怪', '茫然']],
  ['thinking', ['thinking', 'ponder', '思考', '沉思', '琢磨', '认真想']],
  ['determined', ['determined', 'serious', 'firm', '认真', '坚定', '严肃', '笃定']],
  ['wink', ['wink', 'playful', 'tongue', '眨眼', '俏皮', '调皮', '狡黠', '吐舌']],
  ['tease', ['tease', 'smirk', '调侃', '坏笑', '打趣', '戏谑']],
  ['deadpan', ['deadpan', 'speechless', 'disgust', 'disgusted', '无语', '死鱼眼', '嫌弃', '冷漠']],
  ['bored', ['bored', 'dull', '无聊', '发呆', '提不起劲']],
];

const MOOD_MAP: ReadonlyMap<string, MoodBucket> = (() => {
  const map = new Map<string, MoodBucket>();
  for (const [bucket, aliases] of MOOD_ALIASES) {
    for (const a of aliases) {
      map.set(a.toLowerCase(), bucket);
      map.set(a, bucket);
    }
  }
  return map;
})();

interface MoodProfile {
  base: string;
  strong?: string;
  soft?: string;
  question?: string;
  speedDelta: number;
  strongEmotion: boolean;
}

const MOOD_PROFILES: Readonly<Record<MoodBucket, MoodProfile>> = {
  happy: {
    base: '用轻快自然、带着笑意的语气说',
    strong: '用明亮开心、藏不住笑意的语气说',
    soft: '用柔和愉悦、微微含笑的语气说',
    question: '用轻快含笑、尾音微微上扬的语气问',
    speedDelta: 0.01,
    strongEmotion: false,
  },
  angry: {
    base: '用带点恼火、语气发硬的口吻说',
    strong: '用明显生气、加重语气带棱角地反驳',
    soft: '用闷着小脾气、语气偏冷的口吻说',
    question: '用带着不满和质问的语气反问',
    speedDelta: 0.02,
    strongEmotion: true,
  },
  furious: {
    base: '用炸毛发火、声音提高、咬字用力的急躁少女语气反驳',
    strong: '用彻底气炸、声音提高、干脆利落的少女语气斥责',
    soft: '用压着火气、不耐烦且语气偏硬的少女口吻说',
    question: '用急躁冲劲、提高音量的少女语气大声反问',
    speedDelta: 0.04,
    strongEmotion: true,
  },
  shy: {
    base: '用声音放轻、带点害羞和不好意思的语气说',
    strong: '用有点窘迫脸红、急着辩解的害羞语气说',
    soft: '用轻声细气、带点停顿和微颤的害羞语气说',
    question: '用不好意思、尾音轻飘的小声语气问',
    speedDelta: -0.02,
    strongEmotion: true,
  },
  sad: {
    base: '用声音略低、带点失落和轻缓的语气说',
    strong: '用压抑难过、带着叹息感的低落语气说',
    soft: '用声音很轻、拖着点失落尾音的语气说',
    question: '用低落轻缓、带着犹豫的语气问',
    speedDelta: -0.03,
    strongEmotion: true,
  },
  cry: {
    base: '用声音发软、带着委屈和鼻音的语气说',
    strong: '用委屈得快哭出来、声音发颤的语气说',
    soft: '用小声委屈、气声偏轻且拖尾的语气说',
    question: '用委屈巴巴、声音发颤的语气问',
    speedDelta: -0.04,
    strongEmotion: true,
  },
  surprised: {
    base: '用略带惊讶、语调微微扬起的语气说',
    strong: '用明显吃惊、音调抬高且干脆的语气感叹',
    soft: '用轻轻一愣、带着意外感的语气说',
    question: '用意外又好奇、尾音明显上扬的语气追问',
    speedDelta: 0.02,
    strongEmotion: true,
  },
  sleepy: {
    base: '用懒洋洋、声音放轻带点困倦气息的语气说',
    soft: '用困得迷迷糊糊、语速偏慢且轻柔拖尾的语气说',
    question: '用带着困意、慢悠悠轻声的语气问',
    speedDelta: -0.04,
    strongEmotion: true,
  },
  love: {
    base: '用柔软亲近、带着撒娇和暖意的语气说',
    strong: '用满怀欢喜、娇气又亲昵的撒娇语气说',
    soft: '用放轻声音、温柔贴近带气声的语气说',
    question: '用软软撒娇、尾音微微上翘的语气问',
    speedDelta: -0.02,
    strongEmotion: true,
  },
  smug: {
    base: '用得意洋洋、带点轻笑和神气的轻快少女语气说',
    strong: '用眉飞色舞、藏不住笑意的神气少女语气炫耀',
    soft: '用嘴角带笑、暗自得意的轻快少女语气说',
    question: '用带着小得意、挑眉打趣的俏皮少女语气反问',
    speedDelta: 0.04,
    strongEmotion: true,
  },
  pout: {
    base: '用鼓着腮帮子、带点傲娇赌气的口吻说',
    strong: '用嘴硬不服气、带着娇嗔抱怨的傲娇语气说',
    soft: '用闷闷赌气、小声嘀咕的傲娇语气说',
    question: '用带着小委屈和傲娇不服气的语气反问',
    speedDelta: 0.01,
    strongEmotion: true,
  },
  worried: {
    base: '用带着担心和认真关切的轻快少女语气说',
    strong: '用真心着急、语气关切且认真的口吻叮嘱',
    soft: '用轻声关切、带着心疼和担心的语气说',
    question: '用带着担心和认真关切的轻柔语气问',
    speedDelta: 0.01,
    strongEmotion: true,
  },
  flustered: {
    base: '用有点慌张、语速略快带点磕绊感的语气说',
    strong: '用手忙脚乱、急切又窘迫的语气说',
    soft: '用小声窘迫、略带慌乱停顿的语气说',
    question: '用有点慌乱、语速偏快的语气追问',
    speedDelta: 0.03,
    strongEmotion: true,
  },
  scared: {
    base: '用声音收紧、带着一丝害怕的语气说',
    strong: '用吓了一跳、气息发紧且急促的语气说',
    soft: '用压低声音、怯生生放轻的语气说',
    question: '用声音发紧、小心翼翼的语气问',
    speedDelta: 0.02,
    strongEmotion: true,
  },
  excited: {
    base: '用明亮雀跃、节奏轻快有活力的语气说',
    strong: '用特别兴奋、语调上扬且充满干劲的语气说',
    soft: '用难掩期待、轻快上扬的语气说',
    question: '用兴奋期待、尾音明亮上扬的语气问',
    speedDelta: 0.03,
    strongEmotion: true,
  },
  confused: {
    base: '用带着点疑惑和歪头感、尾音微扬的语气说',
    strong: '用满头问号、惊讶不解的语气追问',
    soft: '用轻轻纳闷、慢半拍琢磨的语气说',
    question: '用疑惑不解、尾音自然上扬的语气问',
    speedDelta: -0.01,
    strongEmotion: false,
  },
  thinking: {
    base: '用沉静专注、节奏略缓边想边说的语气说',
    soft: '用放慢语速、轻声琢磨的沉思语气说',
    question: '用边思考边确认的平和语气问',
    speedDelta: -0.02,
    strongEmotion: false,
  },
  determined: {
    base: '用清晰笃定、干脆利落有分寸的语气说',
    strong: '用格外坚定、掷地有声的认真语气说',
    soft: '用沉稳认真、克制笃定的语气说',
    speedDelta: 0,
    strongEmotion: false,
  },
  wink: {
    base: '用灵动俏皮、带点狡黠笑意的语气说',
    strong: '用古灵精怪、活泼挑逗的俏皮语气说',
    soft: '用轻快含笑、眨眼般的俏皮语气说',
    question: '用俏皮打趣、尾音轻扬的语气问',
    speedDelta: 0.01,
    strongEmotion: true,
  },
  tease: {
    base: '用轻快带笑、带着点坏笑调侃的语气说',
    strong: '用犀利又好笑、毫不客气打趣吐槽的语气说',
    soft: '用笑眯眯、轻声逗弄的调侃语气说',
    question: '用明知故问、带着坏笑调侃的语气问',
    speedDelta: 0.01,
    strongEmotion: true,
  },
  deadpan: {
    base: '用平直冷淡、带着一丝无语和嫌弃的语气说',
    strong: '用彻底无语、干脆冷吐槽的平淡语气说',
    soft: '用提不起劲、淡淡嫌弃的平直语气说',
    question: '用一脸无语、冷淡反问的语气问',
    speedDelta: -0.01,
    strongEmotion: true,
  },
  bored: {
    base: '用懒散平淡、提不起劲的随意语气说',
    soft: '用慢吞吞、有点发呆走神的懒散语气说',
    question: '用随口一问、懒散平淡的语气问',
    speedDelta: -0.02,
    strongEmotion: false,
  },
};

const SLEEPY_TONE_RE = /困|倦|迷糊|梦呓|想睡|快睡着|半睡|打瞌睡/;
const COMFORT_TONE_RE = /安慰|安抚|心疼|哄|宠溺/;
const FURIOUS_TONE_RE = /炸毛|暴躁|暴怒|发火|气急|怒斥|埋怨|斥责/;
const SMUG_TONE_RE = /得意|神气|骄傲|臭屁|炫耀|翘起尾巴/;
const SLOW_TONE_RE = /困|倦|懒|轻声|低声|气声|耳语|温柔|轻柔|放轻|慢|疲惫|委屈|哽咽|柔声|小心翼翼|安静/;
const FAST_TONE_RE = /炸毛|愤怒|暴怒|暴躁|急促|激动|兴奋|吐槽|慌张|惊吓|生气|斥责|犀利|雀跃|迫不及待|气急|发火/;
const HAS_DELIVERY_WORD_RE = /说|语气|口气|口吻|口风|声|调|问|叹|哄|念|讲|喊|怼|夸|聊|笑|哭|撒娇|吐槽|抱怨|提醒|安慰|反驳|感叹|叮嘱|炫耀|调侃|打趣|嘀咕|斥责|劝|逗|腔|音/;
const NEUTRAL_TONE_SEGMENT_RE =
  /^(?:(?:自然|平静|正常|平淡|普通|中性|平和|日常|平常)(?:[的地得]?(?:说事|说话|说|语气|口气|口吻|口风|表达|回复|汇报|陈述|讲解|讲))?|(?:客观|常规|正常|如实)?(?:报进展|汇报进展|同步进展|陈述|汇报|说明情况)|neutral|normal|plain|calm|default|matter-of-fact)$/i;

/** 剥离 `<tone>` 中的纯中性前缀/片段；若整体均为中性则返回 null。 */
function stripNeutralToneSegments(cleanTone: string): string | null {
  if (NEUTRAL_MOODS.has(cleanTone.toLowerCase()) || NEUTRAL_MOODS.has(cleanTone) || NEUTRAL_TONE_SEGMENT_RE.test(cleanTone)) {
    return null;
  }
  const parts = cleanTone.split(/[、,，;；]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return cleanTone;
  const kept = parts.filter(
    (part) => !NEUTRAL_MOODS.has(part.toLowerCase()) && !NEUTRAL_MOODS.has(part) && !NEUTRAL_TONE_SEGMENT_RE.test(part),
  );
  if (kept.length === 0) return null;
  if (kept.length === parts.length) return cleanTone;
  return kept.join('、');
}
const V4_COMFORT_INSTRUCT =
  '用温柔柔和、带着心疼暖意轻声安抚的少女语气说';
const FURIOUS_INSTRUCT =
  '用炸毛发火、声音提高、咬字用力干脆的少女语气反驳';

interface InterjectionCue {
  cue: string;
  needsHighSampling: boolean;
  loudCallout?: boolean;
}

/**
 * 识别句首高频中文情绪语气词，为 Qwen3-TTS 注入明确的发声表演锚点，
 * 避免模型把「哼哼」「嘿嘿」「哼」「喂」「呜呜」平铺直叙念成普通字音。
 * 仅在已有情绪（tone / mood）时调用；不修改播报正文以 100% 保护音画同步坐标。
 */
function detectInterjectionCue(text: string | undefined): InterjectionCue | null {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return null;
  let m: RegExpExecArray | null;
  if ((m = /^[「『“"'\s]*(哼哼|嘿嘿|嘻嘻)/.exec(trimmed))) {
    return {
      cue: `开头「${m[1]}」明显带出得意俏皮的轻笑鼻音并略作停顿`,
      needsHighSampling: true,
    };
  }
  if ((m = /^[「『“"'\s]*(哼|切|啧)/.exec(trimmed))) {
    return {
      cue: `开头「${m[1]}」明显发出带鼻音的轻哼并赌气微顿`,
      needsHighSampling: true,
    };
  }
  if ((m = /^[「『“"'\s]*(喂|哎)(?!呀|哟|呦)/.exec(trimmed))) {
    return {
      cue: `开头「${m[1]}」明显提高音量短促有力喊出并略作停顿`,
      needsHighSampling: true,
      loudCallout: true,
    };
  }
  if ((m = /^[「『“"'\s]*(呜呜|嘤嘤)/.exec(trimmed))) {
    return {
      cue: `开头「${m[1]}」明显带出委屈哭腔鼻音和微颤`,
      needsHighSampling: true,
    };
  }
  if ((m = /^[「『“"'\s]*(哎呀|哇|诶|咦)/.exec(trimmed))) {
    return {
      cue: `开头「${m[1]}」抑扬顿挫明显拉高语调并微顿`,
      needsHighSampling: true,
    };
  }
  if ((m = /^[「『“"'\s]*(唔|嗯哼|嗯)(?=[，。…！？!?,.\s])/.exec(trimmed))) {
    return {
      cue: `开头「${m[1]}」带出轻柔气声并微微拉长停顿`,
      needsHighSampling: false,
    };
  }
  return null;
}

const LOW_VOLUME_MOODS: ReadonlySet<string> = new Set(['shy', 'sleepy', 'sad', 'tired', 'cry']);

function withInterjectionCue(
  instruct: string,
  text: string | undefined,
  samplingProfile: 'default' | 'warm' | 'high',
  moodBucket?: string,
): { instruct: string; samplingProfile: 'default' | 'warm' | 'high' } {
  const hit = detectInterjectionCue(text);
  if (!hit) return { instruct, samplingProfile };
  const isLowVolume = (moodBucket !== undefined && LOW_VOLUME_MOODS.has(moodBucket)) || SLOW_TONE_RE.test(instruct);
  if (hit.loudCallout && isLowVolume) {
    return { instruct, samplingProfile };
  }
  const combined = `${instruct}，${hit.cue}`;
  const nextProfile =
    samplingProfile === 'default' && hit.needsHighSampling ? 'high' : samplingProfile;
  return {
    instruct: sanitizeVoiceInstruct(combined) ?? instruct,
    samplingProfile: nextProfile,
  };
}

/**
 * 三层融合情感解析：
 * 1. `tone`（LLM 自由导演词）优先，原样保留自然描述并做轻度语速补偿；
 *    针对「温柔安慰」「炸毛暴躁」「得意」与句首中文语气词做专项声学增强，其余情绪保持原样；
 * 2. `mood`（有效表情词）+ `text` 标点/句式多维兜底；
 * 3. 无标记或 `neutral` 返回 `source: 'none'`，绝不对普通陈述句强行加戏。
 */
const COGITATIVE_MOODS: ReadonlySet<MoodBucket> = new Set(['thinking', 'confused']);
const HIGH_CONTRAST_NEGATIVE_BUCKETS: ReadonlySet<MoodBucket> = new Set([
  'furious', 'angry', 'pout', 'deadpan', 'cry', 'sad',
]);

const CALM_OR_AGREEING_TEXT_RE = /^(?:好的|好呀|好啦|行吧|行啊|可以|没问题|没事|放心|知道了|了解|收到|谢谢|晚安|早安|哈哈|嘿嘿|嘻嘻|嗯嗯|嗯[，。]?)/;

function readableCharCount(text: string | undefined): number {
  if (!text) return 0;
  return (text.match(/[\u4e00-\u9fffA-Za-z0-9]/g) ?? []).length;
}

export function guardShortSampling(
  profile: 'default' | 'warm' | 'high',
  text: string | undefined,
): 'default' | 'warm' | 'high' {
  if (profile === 'high' && text !== undefined && readableCharCount(text) <= 8) {
    return 'default';
  }
  return profile;
}

const NON_DIALOGUE_BASELINE_SOURCES: ReadonlySet<string> = new Set(['creator', 'explore', 'desktop']);
const HIGH_AROUSAL_BASELINE_BUCKETS: ReadonlySet<MoodBucket> = new Set(['excited', 'happy', 'furious', 'angry', 'surprised', 'pout', 'smug']);

function resolveBaselineMood(
  baseline: BaselineVoiceMood | null | undefined,
  text?: string,
  opts?: { explicitNeutral?: boolean },
): ResolvedVoiceEmotion | null {
  if (!baseline) return null;
  if (typeof baseline.source === 'string' && NON_DIALOGUE_BASELINE_SOURCES.has(baseline.source.toLowerCase())) {
    return null;
  }
  if (typeof baseline.intensity === 'number' && Number.isFinite(baseline.intensity) && baseline.intensity < 0.45) {
    return null;
  }
  const customInstruct = sanitizeVoiceInstruct(baseline.instruct);
  const rawMood = typeof baseline.mood === 'string' ? baseline.mood.trim() : '';
  const lowMood = rawMood.toLowerCase();
  const isNeutral = !rawMood || NEUTRAL_MOODS.has(lowMood) || NEUTRAL_MOODS.has(rawMood);
  const bucket = !isNeutral ? (MOOD_MAP.get(lowMood) ?? MOOD_MAP.get(rawMood)) : undefined;
  const profile = bucket ? MOOD_PROFILES[bucket] : undefined;
  const trimmedText = (text ?? '').trim();
  const isShortPlainText = Boolean(
    trimmedText
    && !/[!！]/.test(trimmedText)
    && readableCharCount(trimmedText) <= 8,
  );
  if (isShortPlainText && opts?.explicitNeutral === true) {
    return null;
  }
  const isPlainCalmingText = Boolean(
    trimmedText
    && !/[！？!?]/.test(trimmedText)
    && (CALM_OR_AGREEING_TEXT_RE.test(trimmedText) || (trimmedText.length <= 24 && !/(?:气|烦|滚|别碰|少来|无语|委屈|难过|讨厌)/.test(trimmedText))),
  );
  const isIntense = !isPlainCalmingText
    && ((typeof baseline.intensity === 'number' && baseline.intensity >= 0.65) || baseline.sharpTongue === true);
  const isSharpNegative = Boolean(bucket && HIGH_CONTRAST_NEGATIVE_BUCKETS.has(bucket) && isIntense);
  const pickedProfileInstruct = profile
    ? (isSharpNegative ? (profile.strong ?? profile.base) : (profile.soft ?? profile.base))
    : undefined;
  const instruct = customInstruct ?? (pickedProfileInstruct ? sanitizeVoiceInstruct(pickedProfileInstruct) : undefined);
  if (!instruct) return null;
  const rawDelta = typeof baseline.speedDelta === 'number' && Number.isFinite(baseline.speedDelta)
    ? baseline.speedDelta
    : (profile ? profile.speedDelta * (isSharpNegative ? 0.8 : 0.6) : 0);
  const clampedDelta = Math.round(Math.max(-0.03, Math.min(0.03, rawDelta)) * 1000) / 1000;
  const rawHigh = !isPlainCalmingText && (
    bucket === 'furious'
    || (isSharpNegative && (bucket === 'angry' || bucket === 'pout' || bucket === 'deadpan'))
  );
  return {
    instruct,
    speedDelta: clampedDelta,
    strongEmotion: isSharpNegative,
    samplingProfile: guardShortSampling(rawHigh ? 'high' : 'default', text),
    source: 'baseline',
  };
}

export function resolveVoiceEmotion(input: {
  tone?: string;
  mood?: string;
  text?: string;
  baselineMood?: BaselineVoiceMood | null;
}): ResolvedVoiceEmotion {
  const rawCleanTone = sanitizeVoiceInstruct(input.tone);
  if (rawCleanTone) {
    const cleanTone = stripNeutralToneSegments(rawCleanTone);
    if (!cleanTone) {
      return { instruct: undefined, speedDelta: 0, strongEmotion: false, source: 'none' };
    }
    const isSleepy = SLEEPY_TONE_RE.test(cleanTone);
    const isComfort = !isSleepy && COMFORT_TONE_RE.test(cleanTone);
    if (isComfort) {
      const baseInstruct = /轻声安抚|心疼暖意/.test(cleanTone) ? cleanTone : V4_COMFORT_INSTRUCT;
      const merged = withInterjectionCue(baseInstruct, input.text, 'warm');
      return {
        instruct: sanitizeVoiceInstruct(merged.instruct) ?? cleanTone,
        speedDelta: 0.01,
        strongEmotion: true,
        samplingProfile: guardShortSampling(merged.samplingProfile, input.text),
        source: 'tone',
      };
    }

    const isFurious = !isSleepy && FURIOUS_TONE_RE.test(cleanTone);
    if (isFurious) {
      const baseInstruct = /炸毛发火|咬字用力/.test(cleanTone) ? cleanTone : FURIOUS_INSTRUCT;
      const merged = withInterjectionCue(baseInstruct, input.text, 'high');
      return {
        instruct: sanitizeVoiceInstruct(merged.instruct) ?? cleanTone,
        speedDelta: 0.04,
        strongEmotion: true,
        samplingProfile: guardShortSampling(merged.samplingProfile, input.text),
        source: 'tone',
      };
    }

    const isSmug = !isSleepy && SMUG_TONE_RE.test(cleanTone);
    const baseInstruct =
      cleanTone.length <= 3 &&
      !HAS_DELIVERY_WORD_RE.test(cleanTone) &&
      /^[\u4e00-\u9fff]+$/.test(cleanTone)
        ? `用${cleanTone}的语气说`
        : cleanTone;
    const speedDelta = isSmug
      ? 0.04
      : SLOW_TONE_RE.test(baseInstruct)
        ? -0.04
        : FAST_TONE_RE.test(baseInstruct)
          ? 0.03
          : 0;
    const merged = withInterjectionCue(baseInstruct, input.text, 'default');
    return {
      instruct: sanitizeVoiceInstruct(merged.instruct) ?? baseInstruct,
      speedDelta,
      strongEmotion: true,
      samplingProfile: guardShortSampling(merged.samplingProfile, input.text),
      source: 'tone',
    };
  }

  const moodToken = extractEmotionToken(input.mood);
  const isExplicitNeutral = Boolean(moodToken && (NEUTRAL_MOODS.has(moodToken.toLowerCase()) || NEUTRAL_MOODS.has(moodToken)));
  if (!moodToken || isExplicitNeutral) {
    const fromBaseline = resolveBaselineMood(input.baselineMood, input.text, { explicitNeutral: isExplicitNeutral });
    if (fromBaseline) return fromBaseline;
    return { instruct: undefined, speedDelta: 0, strongEmotion: false, source: 'none' };
  }

  const bucket = MOOD_MAP.get(moodToken.toLowerCase()) ?? MOOD_MAP.get(moodToken);
  if (!bucket) {
    const fromBaseline = resolveBaselineMood(input.baselineMood, input.text);
    if (fromBaseline) return fromBaseline;
    return { instruct: undefined, speedDelta: 0, strongEmotion: false, source: 'none' };
  }

  // Purely cognitive weak markers (`thinking` / `confused`) must not flatten an active strong negative baseline mood.
  if (COGITATIVE_MOODS.has(bucket)) {
    const fromBaseline = resolveBaselineMood(input.baselineMood, input.text);
    if (fromBaseline && (fromBaseline.strongEmotion || fromBaseline.samplingProfile === 'high')) {
      return fromBaseline;
    }
  }

  const profile = MOOD_PROFILES[bucket];
  const text = (input.text ?? '').trim();
  const hasStrongExclaim = /(?:？！|!\?|！？|\?!|！{2,}|!{2,})/.test(text);
  const hasExclaim = /[！!]\s*$/.test(text);
  const hasEllipsis = /(?:…|\.{3,})\s*$/.test(text);
  const hasQuestion = /[？?]\s*$/.test(text);

  let instruct = profile.base;
  let speedDelta = profile.speedDelta;
  let strongEmotion = profile.strongEmotion;

  if (hasStrongExclaim) {
    instruct = profile.strong ?? profile.base;
    speedDelta = Math.min(0.08, speedDelta + 0.01);
    strongEmotion = true;
  } else if (hasEllipsis) {
    instruct = profile.soft ?? profile.base;
    speedDelta = Math.max(-0.04, speedDelta - 0.01);
  } else if (hasQuestion) {
    instruct = profile.question ?? profile.base;
  } else if (hasExclaim && profile.strong) {
    instruct = profile.strong;
    if (bucket === 'smug' || bucket === 'furious') {
      speedDelta = Math.min(0.08, speedDelta + 0.01);
    }
  }

  const baseProfile: 'default' | 'warm' | 'high' =
    bucket === 'love'
      ? 'warm'
      : bucket === 'furious' || (bucket === 'smug' && (hasStrongExclaim || hasExclaim))
        ? 'high'
        : 'default';
  const merged = withInterjectionCue(instruct, text, baseProfile, bucket);

  return {
    instruct: sanitizeVoiceInstruct(merged.instruct),
    speedDelta: Math.round(speedDelta * 1000) / 1000,
    strongEmotion,
    samplingProfile: guardShortSampling(merged.samplingProfile, text),
    source: 'mood',
  };
}
