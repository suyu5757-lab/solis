/**
 * Progressive Tool Routing Registry (P1-3 / Step 2.2 Tool Bloat Reduction):
 * Keeps core companion, memory, pet, proactive, alarm, and workspace tools always active (<= 22 tools),
 * and dynamically activates heavy domain toolsets (browser, douyin, creator_douyin, creator_xhs,
 * web_image, anime_studio, desktop CUA, coding agents) based on:
 *   1. Recent user/event intent keywords (ZH + EN)
 *   2. Sticky tool-call continuity across recent turns (never drops a domain mid-workflow)
 *   3. Optional caller-provided active domains (e.g. active creator scheduler trigger)
 *   4. Unified dormancy capability switches (`capabilities`) so dormant tools are never exposed
 *
 * Unknown/third-party extension tools are passed through by default so extensions are never broken.
 * Set `COOPANION_PROGRESSIVE_TOOLS=0` to disable filtering and expose all non-dormant tools.
 */
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { ToolSchema, ToolTag } from 'cortico/core/types.ts';
import type { CapabilitiesConfig } from '../capabilities.ts';

export type TaskDomain =
  | 'general'
  | 'wechat'
  | 'browser'
  | 'douyin'
  | 'creator'
  | 'creator_douyin'
  | 'creator_xhs'
  | 'web_image'
  | 'anime_studio'
  | 'mac_control'
  | 'cua'
  | 'coding';

export type RoutableToolSchema = ToolSchema & { tags: readonly ToolTag[] };

const BROWSER_TOOLS = new Set([
  'browser_open',
  'browser_search',
  'browser_read',
  'browser_text',
  'browser_find',
  'browser_click',
  'browser_hover',
  'browser_share',
  'browser_type',
  'browser_press',
  'browser_scroll',
  'browser_play',
  'browser_watch',
  'browser_screenshot',
  'browser_download_media',
  'browser_upload_media',
  'browser_back',
  'browser_close',
]);

const DOUYIN_TOOLS = new Set([
  'browser_douyin_task',
  'browser_douyin_ops',
  'douyin_prepare_post',
  'browser_douyin_study',
]);

const CHATGPT_IMAGE_TOOLS = new Set([
  'browser_chatgpt_generate_image',
  'browser_chatgpt_image_status',
  'browser_save_chatgpt_image',
]);

const GOOGLE_FLOW_TOOLS = new Set([
  'browser_flow_generate',
  'browser_flow_status',
  'browser_flow_save_media',
  'browser_flow_switch_account',
]);

const WEB_IMAGE_TOOLS = new Set([
  'browser_chatgpt_generate_image',
  'browser_chatgpt_image_status',
  'browser_save_chatgpt_image',
  'browser_gemini_generate_image',
  'browser_gemini_image_status',
  'browser_gemini_switch_account',
  'browser_save_gemini_image',
  'browser_flow_generate',
  'browser_flow_status',
  'browser_flow_save_media',
  'browser_flow_switch_account',
  'browser_image_workspace',
]);

const ANIME_STUDIO_TOOLS = new Set([
  'anime_studio_assets',
  'anime_studio_submit',
  'anime_studio_job',
  'anime_studio_jobs',
  'anime_studio_cancel',
]);

const CREATOR_DOUYIN_ONLY_TOOLS = new Set([
  'creator_storyboard',
]);

const CREATOR_SHARED_TOOLS = new Set([
  'creator_status',
  'creator_task',
  'creator_prompt',
  'creator_qa',
  'creator_postprocess',
  'creator_prepare_review',
  'creator_publish',
  'creator_engage',
  'creator_analytics',
]);

const WECHAT_TOOLS = new Set([
  'wechat_status',
  'wechat_sessions',
  'wechat_contacts',
  'wechat_history',
  'wechat_search',
  'wechat_get_image',
  'wechat_transcribe_audio',
  'wechat_send',
  'wechat_send_voice',
  'wechat_mute',
  'wechat_proactive_check',
  'wechat_sticker_search',
  'wechat_whitelist',
  'wechat_sticker_manage',
]);

const MAC_CONTROL_TOOLS = new Set([
  'mac_open',
  'mac_fs_list',
  'mac_fs_find',
  'mac_fs_read',
  'mac_fs_organize',
  'mac_system',
  'mac_run_command',
]);

const DESKTOP_SPEECH_TOOLS = new Set([
  'pet_say',
  'pet_ask',
]);

const EXPLICIT_DESKTOP_SPEECH_PATTERN = /桌面(?:上|回|说|冒泡|气泡|聊|问|叫|喊|提醒|弹)|桌宠(?:上|回|说|冒泡|气泡|聊)|电脑(?:上|里)(?:说|回|喊|叫|提醒|冒泡|念)|语音(?:念|读|说)给|出声(?:念|读|说)|pet_say|pet_ask/i;

const WECHAT_KEYWORD_PATTERN = /微信|wechat|群聊|私聊|发微信|查微信|聊天记录|联系人|未读消息|文件传输助手|filehelper|wxid_|@chatroom|白名单|拉.*群|表情包|梗图/i;

export const CREATOR_SCHEDULER_TRIGGER_PATTERN = /\[自主创作|抖音小剧场|douyin-companion|xhs-coffee|creator_task|creator_storyboard|creator_postprocess|creator_qa|creator_prepare_review|creator_publish/i;

export const AUTONOMOUS_EXPLORE_TRIGGER_PATTERN = /\[autonomous-web-explore\]|自主互联网探索|自由探索时间/i;

const MULTI_PLATFORM_EXPLORE_HOST_RE = new RegExp(
  `^https:\\/\\/(?:www\\.)?(?:bilibili\\.com|xiaohongshu\\.com|${['discord', 'com'].join('\\.')}|bsky\\.app)(?:\\/|$)`,
  'i',
);

export type InboundReplyChannel = 'wechat' | 'desktop';

export interface LatestInboundChannel {
  channel: InboundReplyChannel;
  text: string;
  recordIndex: number;
}

const DOMAIN_DEPENDENCIES: Partial<Record<TaskDomain, readonly TaskDomain[]>> = {
  douyin: ['browser', 'creator_douyin', 'web_image'],
  web_image: ['browser'],
  creator: ['creator_douyin', 'creator_xhs', 'web_image', 'browser', 'douyin'],
  creator_douyin: ['web_image', 'browser', 'douyin'],
  creator_xhs: ['web_image', 'browser'],
};

const DOMAIN_KEYWORD_PATTERNS: ReadonlyArray<{ domain: Exclude<TaskDomain, 'general'>; pattern: RegExp }> = [
  {
    domain: 'wechat',
    pattern: /微信|wechat|群聊|私聊|发微信|查微信|聊天记录|联系人|未读消息|文件传输助手|filehelper|wxid_|@chatroom|白名单|拉.*群|表情包|梗图/i,
  },
  {
    domain: 'douyin',
    pattern: /刷抖音|看抖音|逛抖音|抖音学习|拆解视频|抖音|创作者中心|图文发布|发图文|发作品|发一条|评论巡检|巡检班|作品数据|播放量|点赞量|肥鱼本鱼|douyin|aweme|creator\.douyin/i,
  },
  {
    domain: 'creator_douyin',
    pattern: /抖音.*(?:图文|文案|发布|养号|视频|小剧场)|小剧场|配音|配乐|有声|剪映|分镜|douyin-companion|dy_\d+|creator_storyboard|creator_postprocess/i,
  },
  {
    domain: 'creator_xhs',
    pattern: /小红书|xhs|xhs-coffee|发笔记|发小红书|审稿包|审稿单|发吧\s*#|确认发布\s*#|先搁着\s*#|改图\s*\d|定时.*#|封面排字|超分|xhs_\d+|creator_prepare_review|creator_publish/i,
  },
  {
    domain: 'creator',
    pattern: /creator_task|创作者运营|素体|白底图|破次元|导入素材|slot_\d+|发内容|发动态|发视频|小剧场|创作任务/i,
  },
  {
    domain: 'anime_studio',
    pattern: /comfyui|anime.?studio|lora|checkpoint|动漫工作室|anime_studio/i,
  },
  {
    domain: 'web_image',
    pattern: /网页生图|google.?flow|\bflow\b|nano.?banana|生视频|视频生成|chatgpt.*(?:画|生图|图)|gemini.*(?:画|生图|图)|生图|画图|出图|画一张|改图|配图|重画|再画|做新的|参考图|提示词|下一张|第二张|第三张|切号|换号|素材工作区|image.?workspace/i,
  },
  {
    domain: 'browser',
    pattern: /刷抖音|看抖音|逛抖音|自由探索时间|自主互联网探索|浏览器|网页|打开网站|搜一下|搜索一下|查一下|网上看|看视频|b站|bilibili|小红书|xiaohongshu|discord|bluesky|bsky|youtube|https?:\/\/|链接|页面|截图看看网页|上网|访问|网址|打开.*页面|看下.*网/i,
  },
  {
    domain: 'mac_control',
    pattern: /打开.*(?:应用|软件|app|文件夹|目录|桌面|下载|文稿|电脑|访达|finder|终端|浏览器|日历|备忘录|音乐|邮件|vscode|微信|网站|documents|downloads|desktop|~\/|\/users\/)|控制.*电脑|操作.*电脑|找.*文件|搜.*文件|整理.*(?:桌面|下载|文稿|文件夹|目录)|看看.*(?:桌面|下载|文稿|目录|文件夹|剪贴板|电量|电池|wifi|网络)|剪贴板|复制.*剪贴板|移到废纸篓|扔.*废纸篓|新建文件夹|重命名|移动文件|复制文件|运行命令|终端命令|执行命令|shell|brew|git\s+status|mac_(?:open|fs_|system|run_command)/i,
  },
  {
    domain: 'cua',
    pattern: /桌面|屏幕|截屏|看看屏幕|帮我点|点一下|窗口|切到|打开应用|电脑上|cua|accessibility/i,
  },
  {
    domain: 'coding',
    pattern: /写代码|改代码|修\s*bug|重构|调试|仓库|git|codex|opencode|单元测试|编译|打包|脚本/i,
  },
];

/** Classifies a tool name into its owning domain (`general` for core & unknown third-party tools). */
export function classifyToolDomain(toolName: string): TaskDomain {
  if (WECHAT_TOOLS.has(toolName) || toolName.startsWith('wechat_')) return 'wechat';
  if (DOUYIN_TOOLS.has(toolName)) return 'douyin';
  if (CREATOR_DOUYIN_ONLY_TOOLS.has(toolName)) return 'creator_douyin';
  if (CREATOR_SHARED_TOOLS.has(toolName) || toolName.startsWith('creator_')) return 'creator';
  if (WEB_IMAGE_TOOLS.has(toolName)) return 'web_image';
  if (BROWSER_TOOLS.has(toolName)) return 'browser';
  if (ANIME_STUDIO_TOOLS.has(toolName)) return 'anime_studio';
  if (MAC_CONTROL_TOOLS.has(toolName) || toolName.startsWith('mac_')) return 'mac_control';
  if (toolName.startsWith('pet_cua_')) return 'cua';
  if (toolName.startsWith('codex_') || toolName.startsWith('opencode_')) return 'coding';
  return 'general';
}

function isToolAllowedByCapabilities(
  toolName: string,
  capabilities?: Partial<CapabilitiesConfig>,
): boolean {
  if (!capabilities) return true;
  if (capabilities.chatgptImage === false && CHATGPT_IMAGE_TOOLS.has(toolName)) return false;
  if (capabilities.googleFlow === false && GOOGLE_FLOW_TOOLS.has(toolName)) return false;
  if (capabilities.animeStudio === false && ANIME_STUDIO_TOOLS.has(toolName)) return false;
  if (capabilities.macControl === false && (MAC_CONTROL_TOOLS.has(toolName) || toolName.startsWith('mac_'))) return false;
  if (capabilities.desktopCua === false && toolName.startsWith('pet_cua_')) return false;
  if (capabilities.opencodeAgent === false && toolName.startsWith('opencode_')) return false;
  if (capabilities.codexAgent === false && toolName.startsWith('codex_')) return false;
  return true;
}

function extractRecordText(record: ContextRecord): string {
  const { item } = record;
  if (item.type === 'message') {
    if (typeof item.content === 'string') return item.content;
    if (Array.isArray(item.content)) {
      return item.content
        .map((part) => (typeof part === 'object' && part && 'text' in part && typeof part.text === 'string' ? part.text : ''))
        .join('\n');
    }
    return '';
  }
  if (item.type === 'function_call_output') {
    return typeof item.output === 'string' ? item.output : '';
  }
  return '';
}

function expandDependencies(domains: Set<TaskDomain>): Set<TaskDomain> {
  const result = new Set<TaskDomain>(domains);
  result.add('general');
  for (const domain of [...result]) {
    const deps = DOMAIN_DEPENDENCIES[domain];
    if (deps) {
      for (const dep of deps) result.add(dep);
    }
  }
  return result;
}

export interface ToolRoutingOptions {
  /** Additional domains forced active by live runtime state (e.g. an open browser session). */
  forcedDomains?: Iterable<TaskDomain>;
  /** Number of recent non-system text turns to scan for intent keywords. Default: 4. */
  recentTextWindow?: number;
  /** Number of recent context records to scan for sticky tool-call continuity. Default: 16. */
  stickyRecordWindow?: number;
  /** Optional dormant-capability map; tools for disabled capabilities are always filtered out. */
  capabilities?: Partial<CapabilitiesConfig>;
  /** Explicitly disable progressive filtering when false. */
  enabled?: boolean;
}

function isIgnoredChannelFrame(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /^(?:#\s*(?:交接笔记|原文摘录)|\[system\]\s*The handoff is done|送达了\s*#|做了:)/m.test(trimmed);
}

/**
 * Inspects recent external event frames / user turns in reverse chronological order to identify
 * which human conversation channel (`wechat` vs `desktop`) originated the current turn.
 */
export function detectLatestInboundChannel(
  records: readonly ContextRecord[],
): LatestInboundChannel | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]!;
    const isUserTurn = rec.item.type === 'message' && rec.item.role === 'user';
    const isEventFrame = rec.item.type === 'function_call_output' && Boolean(rec.context.frame?.events?.length);
    if (!isUserTurn && !isEventFrame) continue;
    const text = extractRecordText(rec);
    if (!text.trim() || isIgnoredChannelFrame(text)) continue;

    // A single event frame may batch multiple events; scan lines from the bottom so the latest event wins.
    const lines = text.split('\n');
    let latestWeChatLine = -1;
    let latestDesktopLine = -1;
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]!;
      if (/^\[微信(?:私聊|群)\s+/.test(line) || /Do not call pet_say or pet_ask/i.test(line)) {
        latestWeChatLine = li;
      } else if (
        /(?:^|\s)\[(?:typed|voice|answer)\]\s+/.test(line)
        || /随机主动互动时刻|Prefer desktop companionship/i.test(line)
      ) {
        latestDesktopLine = li;
      }
    }
    if (latestWeChatLine >= 0 && latestWeChatLine >= latestDesktopLine) {
      return {
        channel: 'wechat',
        text: lines.slice(latestWeChatLine).join('\n'),
        recordIndex: i,
      };
    }
    if (latestDesktopLine >= 0 && latestDesktopLine > latestWeChatLine) {
      return {
        channel: 'desktop',
        text: lines.slice(latestDesktopLine).join('\n'),
        recordIndex: i,
      };
    }
  }
  return null;
}

/**
 * Returns true if the most recent non-system inbound turn or event frame explicitly comes from
 * the autonomous creator scheduler or references creator/Douyin/XHS workflows.
 */
export function isCreatorTriggerTurn(records: readonly ContextRecord[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]!;
    const isUserTurn = rec.item.type === 'message' && rec.item.role === 'user';
    const isEventFrame = rec.item.type === 'function_call_output' && Boolean(rec.context.frame?.events?.length);
    if (!isUserTurn && !isEventFrame) continue;
    const text = extractRecordText(rec);
    if (!text.trim() || isIgnoredChannelFrame(text)) continue;
    return CREATOR_SCHEDULER_TRIGGER_PATTERN.test(text)
      || DOMAIN_KEYWORD_PATTERNS.some(({ domain, pattern }) =>
        (domain === 'creator' || domain === 'creator_douyin' || domain === 'creator_xhs' || domain === 'douyin')
        && pattern.test(text),
      );
  }
  return false;
}

/**
 * Computes runtime-forced task domains from unfinished creator tasks (only on creator turns)
 * and any currently open built-in browser page (kept active regardless of turn keywords).
 */
/**
 * Returns true when the most recent non-system inbound turn or event frame is an
 * autonomous web exploration heartbeat wakeup.
 */
export function isAutonomousExploreTriggerTurn(records: readonly ContextRecord[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]!;
    const isUserTurn = rec.item.type === 'message' && rec.item.role === 'user';
    const isEventFrame = rec.item.type === 'function_call_output' && Boolean(rec.context.frame?.events?.length);
    if (!isUserTurn && !isEventFrame) continue;
    const text = extractRecordText(rec);
    if (!text.trim() || isIgnoredChannelFrame(text)) continue;
    return AUTONOMOUS_EXPLORE_TRIGGER_PATTERN.test(text);
  }
  return false;
}

export function resolveRuntimeForcedDomains(opts: {
  records: readonly ContextRecord[];
  hasActiveUnfinishedTasks?: boolean;
  liveBrowserUrl?: string | null;
  autonomousExploreActive?: boolean;
}): Set<TaskDomain> {
  const forced = new Set<TaskDomain>();
  const creatorTurn = isCreatorTriggerTurn(opts.records);
  if (creatorTurn && opts.hasActiveUnfinishedTasks) {
    forced.add('creator_douyin');
    forced.add('creator_xhs');
    forced.add('web_image');
    forced.add('browser');
    forced.add('douyin');
  }
  if (isAutonomousExploreTriggerTurn(opts.records) || opts.autonomousExploreActive) {
    forced.add('browser');
    forced.add('douyin');
  }
  const liveUrl = (opts.liveBrowserUrl ?? '').trim();
  if (liveUrl) {
    forced.add('browser');
    if (
      /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(liveUrl)
      || /^https:\/\/(?:flow\.google\.com|labs\.google\/fx\/(?:[a-z-]+\/)?tools\/flow)(?:\/|$)/i.test(liveUrl)
    ) {
      forced.add('web_image');
    } else if (/^https:\/\/(?:(?:www|creator)\.)?douyin\.com(?:\/|$)/i.test(liveUrl)) {
      forced.add('douyin');
      forced.add('creator_douyin');
      forced.add('web_image');
    } else if (MULTI_PLATFORM_EXPLORE_HOST_RE.test(liveUrl)) {
      forced.add('browser');
      forced.add('douyin');
    }
  }
  return forced;
}

/**
 * Infers which task domains should be active for the upcoming LLM request.
 */
export function inferActiveDomains(
  records: readonly ContextRecord[],
  options: ToolRoutingOptions = {},
): Set<TaskDomain> {
  const active = new Set<TaskDomain>(['general']);
  if (options.forcedDomains) {
    for (const domain of options.forcedDomains) active.add(domain);
  }

  const latestChannel = detectLatestInboundChannel(records);
  if (latestChannel?.channel === 'wechat') {
    active.add('wechat');
  }

  const stickyWindow = Math.max(1, options.stickyRecordWindow ?? 16);
  const stickyStart = Math.max(0, records.length - stickyWindow);

  // 1. Sticky continuity: keep any domain active if one of its tools was called recently.
  //    On a fresh Desktop turn, do NOT leak `wechat` stickiness from earlier WeChat turns;
  //    only keep `wechat` sticky if it was already invoked AFTER the latest Desktop input.
  for (let i = stickyStart; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.item.type === 'function_call' && typeof rec.item.name === 'string') {
      const domain = classifyToolDomain(rec.item.name);
      if (domain === 'general') continue;
      if (domain === 'wechat' && latestChannel?.channel === 'desktop' && i <= latestChannel.recordIndex) {
        continue;
      }
      if (domain === 'mac_control' && latestChannel?.channel === 'wechat') {
        continue;
      }
      active.add(domain);
    }
  }

  // 2. Intent keywords from recent user messages and external event frames.
  const textWindow = Math.max(1, options.recentTextWindow ?? 4);
  const recentTexts: string[] = [];
  for (let i = records.length - 1; i >= 0 && recentTexts.length < textWindow; i--) {
    const rec = records[i]!;
    if (rec.item.type === 'message' && rec.item.role === 'system') continue;
    const isUserTurn = rec.item.type === 'message' && rec.item.role === 'user';
    const isEventFrame = rec.item.type === 'function_call_output' && Boolean(rec.context.frame?.events?.length);
    if (!isUserTurn && !isEventFrame) continue;
    const text = extractRecordText(rec);
    if (text.trim()) recentTexts.push(text);
  }

  if (recentTexts.length > 0) {
    const combined = recentTexts.join('\n');
    for (const { domain, pattern } of DOMAIN_KEYWORD_PATTERNS) {
      if (domain === 'wechat' && latestChannel?.channel === 'desktop') {
        // On a Desktop turn, only activate WeChat tools when the current Desktop turn asks for WeChat.
        if (WECHAT_KEYWORD_PATTERN.test(latestChannel.text)) active.add('wechat');
        continue;
      }
      if (domain === 'mac_control' && (latestChannel?.channel === 'wechat' || options.capabilities?.macControl === false)) {
        // WeChat hard isolation: never expose Mac control tools on WeChat turns.
        continue;
      }
      if (domain === 'cua' && latestChannel?.channel === 'wechat') {
        // On a WeChat turn, do NOT leak stale CUA/screenshot tools from earlier Desktop turns unless the current WeChat turn asks for desktop/screen control.
        if (pattern.test(latestChannel.text)) active.add('cua');
        continue;
      }
      if (domain === 'anime_studio' && options.capabilities?.animeStudio === false) {
        continue;
      }
      if (pattern.test(combined)) active.add(domain);
    }
  }

  return expandDependencies(active);
}

/**
 * Filters `allSchemas` down to tools belonging to `activeDomains`, preserving declaration order.
 */
export function resolveActiveTools<T extends { name: string }>(
  allSchemas: readonly T[],
  activeDomains: ReadonlySet<TaskDomain> | TaskDomain,
  capabilities?: Partial<CapabilitiesConfig>,
): T[] {
  const allowed = typeof activeDomains === 'string'
    ? expandDependencies(new Set<TaskDomain>([activeDomains]))
    : expandDependencies(new Set<TaskDomain>(activeDomains));
  const creatorTrackActive = allowed.has('creator') || allowed.has('creator_douyin') || allowed.has('creator_xhs');
  return allSchemas.filter((tool) => {
    if (!isToolAllowedByCapabilities(tool.name, capabilities)) return false;
    const domain = classifyToolDomain(tool.name);
    if (domain === 'creator') return creatorTrackActive;
    return allowed.has(domain);
  });
}

/**
 * End-to-end request hook for Cortico `MainLoopDeps.selectToolsForRequest`.
 * Enforces Origin Channel Affinity: when the latest human turn came from WeChat and did not
 * explicitly request a Desktop bubble/voice reply, hides `pet_say`/`pet_ask` so replies stay in WeChat.
 * Also hard-isolates all `mac_*` local Mac control tools from WeChat turns.
 */
export function selectToolsForContext(
  records: readonly ContextRecord[],
  allSchemas: readonly RoutableToolSchema[],
  options: ToolRoutingOptions = {},
): RoutableToolSchema[] {
  const latestChannel = detectLatestInboundChannel(records);
  let selected = (options.enabled === false || process.env.COOPANION_PROGRESSIVE_TOOLS === '0')
    ? allSchemas.filter((tool) => isToolAllowedByCapabilities(tool.name, options.capabilities))
    : resolveActiveTools(allSchemas, inferActiveDomains(records, options), options.capabilities);
  if (latestChannel?.channel === 'wechat') {
    selected = selected.filter((tool) => !MAC_CONTROL_TOOLS.has(tool.name) && !tool.name.startsWith('mac_'));
    if (!EXPLICIT_DESKTOP_SPEECH_PATTERN.test(latestChannel.text)) {
      selected = selected.filter((tool) => !DESKTOP_SPEECH_TOOLS.has(tool.name));
    }
  }
  return selected;
}
