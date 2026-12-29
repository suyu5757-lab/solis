/**
 * Definition and configuration schema for the bundled Creator Ops World (`worlds.creator`).
 */
import type { Language } from 'cortico/core/language.ts';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import { describeTools, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import type { ModelLanguage } from '../../language.ts';
import type { ActionGate } from '../../action-gate.ts';
import type { WeChatVisionEndpoint } from '../wechat/vision.ts';
import type { ProxyRouteResolver } from './egress-check.ts';
import { CREATOR_TOOL_DECLS } from './tools.ts';
import {
  CREATOR_WORLD_ID,
  CreatorWorld,
  DEFAULT_CREATOR_CONFIG,
  readCreatorConfig,
  type CreatorWorldConfig,
  type DouyinObservationPillar,
} from './world.ts';

export const CREATOR_ID = CREATOR_WORLD_ID;
const CREATOR_CONFIG = 'worlds.creator';

export function creatorConfigGroup(language: Language = 'zh'): ConfigGroup {
  const zh = language === 'zh' || language === 'zh-Hant';
  return {
    id: 'world:creator',
    owner: 'world:creator',
    schema: {
      type: 'object',
      title: zh ? '抖音 & 小红书创作者运营（Creator Ops）' : 'Creator Ops (Douyin & Xiaohongshu)',
      properties: {
        [`${CREATOR_CONFIG}.autonomyLevel`]: {
          type: 'string',
          enum: ['L1', 'L2', 'L3'],
          title: zh ? '自治级别' : 'Autonomy level',
          description: zh
            ? 'L1：发文与评论均需主人微信口令确认（默认）；L2：正向常规评论可自动回复，发文与敏感评论仍需确认；L3：默认发文仍需主人确认，仅同时开启 allowUnattendedL3 才允许无人值守发布。'
            : 'L1: owner confirmation for all publishes/comments (default); L2: auto-reply routine positive comments; L3: publishing still requires owner confirmation unless allowUnattendedL3 is explicitly enabled.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.allowUnattendedL3`]: {
          type: 'boolean',
          title: zh ? '允许 L3 无人值守发布' : 'Allow unattended L3 publishing',
          description: zh
            ? '默认关闭。仅当自治级别为 L3 且显式开启本开关时，才跳过主人微信放行口令。'
            : 'Off by default. Only skips explicit owner WeChat release confirmation when autonomyLevel is L3 and this switch is enabled.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsMcpUrl`]: {
          type: 'string',
          title: zh ? '小红书 MCP 地址' : 'Xiaohongshu MCP URL',
          description: zh ? '本地 xiaohongshu-mcp Streamable HTTP 地址，默认 http://127.0.0.1:18060/mcp。' : 'Local xiaohongshu-mcp HTTP endpoint.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinMcpUrl`]: {
          type: 'string',
          title: zh ? '抖音 MCP 地址' : 'Douyin MCP URL',
          description: zh ? '本地 douyin-mcp HTTP 地址，默认 http://127.0.0.1:18061/mcp。' : 'Local douyin-mcp HTTP endpoint.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.proxyHandlesDomesticDirect`]: {
          type: 'boolean',
          title: zh ? '代理客户端已配置国内直连分流' : 'Proxy app already splits domestic domains DIRECT',
          description: zh
            ? '当 Clash/Mihomo 规则已将 *.douyin.com / *.xiaohongshu.com 设为 DIRECT 时开启，避免系统代理端口误报拦截。'
            : 'Enable when your local proxy rules already route domestic creator domains DIRECT.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.sauFallbackEnabled`]: {
          type: 'boolean',
          title: zh ? '启用 social-auto-upload 降级热备' : 'Enable social-auto-upload fallback',
          description: zh ? '上游 MCP 失效时允许降级切换至 sau CLI。' : 'Allow fallback to sau CLI when MCP is unavailable.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.cookieCheckMinutes`]: {
          type: 'integer',
          minimum: 10,
          maximum: 720,
          title: zh ? 'Cookie 巡检间隔（分钟）' : 'Cookie health check interval (minutes)',
          description: zh ? '默认 120 分钟（2 小时），失效自动熔断并微信通知主人。' : 'Default 120 minutes; trips circuit breaker and alerts owner on failure.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinAutonomousPublish`]: {
          type: 'boolean',
          title: zh ? '抖音全自主创作与发布（仅限 douyin-companion）' : 'Douyin autonomous create & publish (douyin-companion only)',
          description: zh
            ? '默认关闭。仅对 douyin-companion 轨道生效：开启后允许曦自主选题、配乐并在通过 Pre-Flight 自检后跳过微信人工票据直接发布（失败自动降级存草稿）；对小红书 xhs-coffee 完全无效。'
            : 'Off by default. Applies strictly to douyin-companion: lets Xi autonomously plan, pick BGM, and publish after Pre-Flight checks without a WeChat ticket (auto-saves draft on abort). Never affects xhs-coffee.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinMaxPostsPerDay`]: {
          type: 'integer',
          minimum: 1,
          maximum: 5,
          title: zh ? '抖音自主发布每日上限' : 'Douyin autonomous max posts per day',
          description: zh
            ? '抖音自主模式下的每日发布上限（1–5 篇，默认 1 篇），统计当日已发布/审核中/发布中数量，防止高频触发风控。'
            : 'Daily post cap (1-5, default 1) under Douyin autonomous mode counting today\'s PUBLISHED/UNDER_REVIEW/PUBLISHING posts.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinPublishTimeMonSat`]: {
          type: 'string',
          title: zh ? '抖音每日发布时间（周一至周六）' : 'Douyin daily publish time (Mon-Sat)',
          description: zh
            ? '本地时间 HH:MM（默认 20:00）。白天提前完成创作并停在 READY，到点后统一发布。'
            : 'Local HH:MM (default 20:00). Daytime prep finishes early and holds at READY until this release time.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinPublishTimeSun`]: {
          type: 'string',
          title: zh ? '抖音每日发布时间（周日）' : 'Douyin daily publish time (Sunday)',
          description: zh
            ? '本地时间 HH:MM（默认 18:00）。白天提前完成创作并停在 READY，到点后统一发布。'
            : 'Local HH:MM (default 18:00). Daytime prep finishes early and holds at READY until this release time.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinRequireAiDisclosure`]: {
          type: 'boolean',
          title: zh ? '抖音发布强制勾选「内容由AI生成」声明' : 'Require Douyin AI-generated content declaration',
          description: zh
            ? '默认开启。抖音轨道每次发布都会自动勾选平台官方「内容由AI生成」自主声明。'
            : 'On by default. Enables Douyin official AI-generated content self-declaration on every publish.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinPostPublishShare`]: {
          type: 'boolean',
          title: zh ? '抖音自主发布后微信分享给主人' : 'Share Douyin autonomous post with owner on WeChat',
          description: zh
            ? '默认开启。抖音自主发布成功后，给主人发一条简短自然的“刚发了新动态”分享消息。'
            : 'On by default. Sends a short casual WeChat note to the owner after an autonomous Douyin post is published.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinTopicFocus`]: {
          type: 'string',
          title: zh ? '抖音定向选题池（可选，逗号分隔）' : 'Douyin topic focus keywords (optional, comma-separated)',
          description: zh
            ? '留空时完全在《一个 AI 少女的人类观察日记》4 子栏内自主选题；填入关键词（逗号或换行分隔，最多 12 条，每条 ≤ 24 字）时将在选材桥与上游探索中获得优先加权，同时每批保留至少 1 个自主发现槽位。'
            : 'Leave empty for full autonomous discovery across the 4 observation-diary pillars; up to 12 comma/newline-separated keywords (<= 24 chars each) boost matching topics while keeping at least 1 autonomous slot per batch.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinObservationPillars.human_quirks`]: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          title: zh ? '子栏配比：人类迷惑行为大赏' : 'Pillar weight: Human quirks',
          description: zh ? '《人类观察日记》子栏相对目标权重（默认 40）。' : 'Relative target weight for human_quirks (default 40).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinObservationPillars.ai_vs_human`]: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          title: zh ? '子栏配比：人机反差与同行观察' : 'Pillar weight: AI vs human',
          description: zh ? '《人类观察日记》子栏相对目标权重（默认 30）。' : 'Relative target weight for ai_vs_human (default 30).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinObservationPillars.life_hack_story`]: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          title: zh ? '子栏配比：避坑与反常识小招' : 'Pillar weight: Life hack story',
          description: zh ? '《人类观察日记》子栏相对目标权重（默认 20）。' : 'Relative target weight for life_hack_story (default 20).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinObservationPillars.cyber_thought`]: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          title: zh ? '子栏配比：AI 室友温柔脑洞' : 'Pillar weight: Cyber thought',
          description: zh ? '《人类观察日记》子栏相对目标权重（默认 10）。' : 'Relative target weight for cyber_thought (default 10).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.tracks.xhs.enabled`]: {
          type: 'boolean',
          title: zh ? '启用小红书轨道（xhs-coffee）' : 'Enable Xiaohongshu track (xhs-coffee)',
          description: zh
            ? '默认开启。关闭后将停用小红书轨道的创建、复审与发布流程，仅保留抖音轨道独立运行。'
            : 'On by default. Disables Xiaohongshu track task creation, review, and publishing while keeping Douyin independent.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliPolicy.publish`]: {
          type: 'string',
          enum: ['cli_with_browser_fallback', 'cli_only', 'browser_only'],
          title: zh ? '抖音发布后端策略' : 'Douyin publish backend policy',
          description: zh ? 'cli_with_browser_fallback 优先 CLI 仅提交前失败时回退浏览器；cli_only 纯 CLI；browser_only 纯浏览器。' : 'Backend routing for Douyin publishing.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliPolicy.engage`]: {
          type: 'string',
          enum: ['cli_with_browser_fallback', 'cli_only', 'browser_only'],
          title: zh ? '抖音评论互动后端策略' : 'Douyin engagement backend policy',
          description: zh ? '按场景独立配置评论读取与回复后端路由。' : 'Backend routing for Douyin comments and engagement.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliPolicy.analytics`]: {
          type: 'string',
          enum: ['cli_with_browser_fallback', 'cli_only', 'browser_only'],
          title: zh ? '抖音数据分析后端策略' : 'Douyin analytics backend policy',
          description: zh ? '按场景独立配置作品数据与会话健康度采集后端路由。' : 'Backend routing for Douyin metrics and cookie health.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliPolicy.research`]: {
          type: 'string',
          enum: ['cli_with_browser_fallback', 'cli_only', 'browser_only'],
          title: zh ? '抖音热点素材后端策略' : 'Douyin research backend policy',
          description: zh ? '按场景独立配置热搜、检索与参考素材拉取后端路由。' : 'Backend routing for Douyin trends and reference material.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliPublishProvider`]: {
          type: 'string',
          enum: ['sau', 'douyin-cli'],
          title: zh ? '抖音发布 CLI 提供方' : 'Douyin publish CLI provider',
          description: zh ? '发布优先使用 sau（social-auto-upload）或 douyin-cli。' : 'Primary CLI provider for Douyin publishing (default sau).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliOpsProvider`]: {
          type: 'string',
          enum: ['douyin-cli', 'sau'],
          title: zh ? '抖音运营 CLI 提供方' : 'Douyin ops CLI provider',
          description: zh ? '评论、数据、热点与下载使用的 CLI 提供方（默认 douyin-cli）。' : 'Primary CLI provider for engage/analytics/research (default douyin-cli).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliBinaries.sau`]: {
          type: 'string',
          title: zh ? '自定义 sau 可执行路径' : 'Custom sau executable path',
          description: zh ? '可选自定义 social-auto-upload（sau）可执行文件路径，留空使用 PATH。' : 'Optional path to the sau binary; leave empty to use PATH.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliBinaries.douyin`]: {
          type: 'string',
          title: zh ? '自定义 douyin CLI 可执行路径' : 'Custom douyin CLI executable path',
          description: zh ? '可选自定义 douyin CLI 可执行文件路径，留空使用 PATH。' : 'Optional path to the douyin CLI binary; leave empty to use PATH.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliBinaries.openCli`]: {
          type: 'string',
          title: zh ? '自定义官方 douyin-open-cli 可执行路径' : 'Custom official douyin-open-cli executable path',
          description: zh ? '可选自定义抖音开放平台官方只读 douyin-open-cli 可执行文件路径，留空使用 PATH。' : 'Optional path to the official read-only douyin-open-cli binary; leave empty to use PATH.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.douyinCliAccount`]: {
          type: 'string',
          title: zh ? '抖音 CLI 默认账号标识' : 'Default Douyin CLI account identifier',
          description: zh ? '供本地 CLI 会话匹配使用的账号标识（仅标识名，非密码或 Cookie）。' : 'Default account identifier passed to local Douyin CLI tools.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliPolicy.publish`]: {
          type: 'string',
          enum: ['cli_with_mcp_fallback', 'cli_only', 'mcp_only'],
          title: zh ? '小红书发布后端策略' : 'Xiaohongshu publish backend policy',
          description: zh ? 'cli_with_mcp_fallback 优先 CLI 仅提交前失败时回退 MCP；cli_only 纯 CLI；mcp_only 纯 MCP。' : 'Backend routing for Xiaohongshu publishing.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliPolicy.engage`]: {
          type: 'string',
          enum: ['cli_with_mcp_fallback', 'cli_only', 'mcp_only'],
          title: zh ? '小红书评论互动后端策略' : 'Xiaohongshu engagement backend policy',
          description: zh ? '按场景独立配置小红书评论读取与回复后端路由。' : 'Backend routing for Xiaohongshu comments and engagement.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliPolicy.research`]: {
          type: 'string',
          enum: ['cli_with_mcp_fallback', 'cli_only', 'mcp_only'],
          title: zh ? '小红书检索调研后端策略' : 'Xiaohongshu research backend policy',
          description: zh ? '按场景独立配置小红书垂类检索与帖子详情后端路由。' : 'Backend routing for Xiaohongshu search and feed details.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliPublishProvider`]: {
          type: 'string',
          enum: ['sau', 'xhs-cli'],
          title: zh ? '小红书发布 CLI 提供方' : 'Xiaohongshu publish CLI provider',
          description: zh ? '发布优先使用 sau（social-auto-upload）或 xhs-cli。' : 'Primary CLI provider for Xiaohongshu publishing (default sau).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliOpsProvider`]: {
          type: 'string',
          enum: ['xhs-cli', 'sau'],
          title: zh ? '小红书运营 CLI 提供方' : 'Xiaohongshu ops CLI provider',
          description: zh ? '检索、详情与评论维护使用的 CLI 提供方（默认 xhs-cli）。' : 'Primary CLI provider for Xiaohongshu research/engagement (default xhs-cli).',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliBinaries.sau`]: {
          type: 'string',
          title: zh ? '小红书自定义 sau 可执行路径' : 'Custom sau executable path for XHS',
          description: zh ? '可选自定义 social-auto-upload（sau）可执行文件路径，留空使用 PATH。' : 'Optional path to the sau binary; leave empty to use PATH.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliBinaries.xhs`]: {
          type: 'string',
          title: zh ? '自定义 xhs CLI 可执行路径' : 'Custom xhs CLI executable path',
          description: zh ? '可选自定义 xiaohongshu-cli（xhs）可执行文件路径，留空使用 PATH。' : 'Optional path to the xhs CLI binary; leave empty to use PATH.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsCliAccount`]: {
          type: 'string',
          title: zh ? '小红书 CLI 默认账号标识' : 'Default Xiaohongshu CLI account identifier',
          description: zh ? '供本地 CLI 会话匹配使用的账号标识（如 xhs_coffee，严禁传显示名或 Cookie）。' : 'Default account identifier passed to local Xiaohongshu CLI tools.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsRequireAiDisclosure`]: {
          type: 'boolean',
          title: zh ? '小红书发布勾选 AI 生成声明' : 'Require Xiaohongshu AI-generated content declaration',
          description: zh ? '默认关闭。仅当底层发布工具支持 AI 声明勾选且显式开启时生效。' : 'Off by default. Enables AI content disclosure on Xiaohongshu publish when supported.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsPreferredPublishTime`]: {
          type: 'string',
          title: zh ? '小红书建议发布黄金时段' : 'Xiaohongshu preferred publish window',
          description: zh ? '本地时间 HH:MM（默认 19:30），仅作为主人微信复审包与 SOP 的建议窗口（仍需主人放行口令）。' : 'Local HH:MM (default 19:30) shown as suggested publish window in owner review pack.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsLocalStyleModelUrl`]: {
          type: 'string',
          title: zh ? '小红书专用本地润色模型地址' : 'Dedicated Xiaohongshu local style-rewriter URL',
          description: zh
            ? '小红书手冲笔记专用 7B 润色服务本地 OpenAI 兼容地址；留空表示停用，绝不回退至微信润色服务。'
            : 'Dedicated local OpenAI-compatible URL for XHS 7B style rewriter; empty disables it without falling back to WeChat rewriter.',
          'x-hot': true,
        },
        [`${CREATOR_CONFIG}.xhsLocalStyleModelName`]: {
          type: 'string',
          title: zh ? '小红书专用本地润色模型别名' : 'Dedicated Xiaohongshu local style-rewriter model name',
          description: zh ? '默认 xhs-rewriter-v1-7b。' : 'Default xhs-rewriter-v1-7b.',
          'x-hot': true,
        },
      },
    },
  };
}

import type {
  CreativeCanvasRenderRequest,
  CreativeCanvasRenderResult,
  VerifiedCreatorDouyinPublishRequest,
  VerifiedCreatorDouyinPublishResult,
} from '../../browser/world.ts';
import type {
  DouyinGrowthTopicBriefs,
  DouyinPerformanceFeedbackResult,
  DouyinStoryPoolItem,
  StoryPoolPillarHint,
  StoryPoolStatus,
  StorySourcePack,
} from '../../growth/continuous-engine.ts';
import type { CreatorLocalStyleModel } from './copy-rewriter.ts';

export interface CreatorAssembly {
  modelLanguage: () => ModelLanguage;
  language?: () => Language;
  readConfig: () => CreatorWorldConfig;
  workspaceDir: string;
  runtimeDir: string;
  experienceLogFile?: string;
  gate?: ActionGate;
  getVisionEndpoint?: () => WeChatVisionEndpoint | null;
  getLocalStyleModel?: () => CreatorLocalStyleModel | null;
  getXhsLocalStyleModel?: () => CreatorLocalStyleModel | null;
  getExtraBannedPhrases?: () => string[];
  sendOwnerWeChat?: (payload: { chatId?: string; text: string; imagePath?: string }) => Promise<{ ok: boolean; error?: string }>;
  douyinBrowserPublisher?: (req: VerifiedCreatorDouyinPublishRequest) => Promise<VerifiedCreatorDouyinPublishResult>;
  creativeCanvasRenderer?: (req: CreativeCanvasRenderRequest) => Promise<CreativeCanvasRenderResult>;
  getDouyinGrowthBriefs?: (opts?: {
    limit?: number;
    lookbackDays?: number;
    observationPillars?: Partial<Record<DouyinObservationPillar, number>>;
    topicFocus?: readonly string[];
  }) => DouyinGrowthTopicBriefs | null;
  hydrateDouyinStorySource?: (nodeIds: string | readonly string[], opts?: { timeoutMs?: number }) => Promise<StorySourcePack | null>;
  markDouyinGrowthConsumed?: (input: {
    nodeIds: string[];
    taskId: string;
    status: 'reserved' | 'published' | 'dismissed';
    postId?: string | null;
    contentPillar?: DouyinObservationPillar | null;
  }) => void;
  listDouyinStoryPoolCandidates?: (opts?: {
    status?: StoryPoolStatus | readonly StoryPoolStatus[];
    pillarHint?: StoryPoolPillarHint;
    limit?: number;
  }) => DouyinStoryPoolItem[];
  getDouyinStoryPoolItem?: (id: string) => DouyinStoryPoolItem | null;
  updateDouyinStoryPoolStatus?: (input: {
    id: string;
    status: StoryPoolStatus;
    rejectReason?: string | null;
    taskId?: string | null;
  }) => boolean;
  recordDouyinGrowthFeedback?: (input: {
    taskId: string;
    engagementScore: number;
    views?: number;
    recipeIds?: string[];
  }) => DouyinPerformanceFeedbackResult | null;
  resolveRoute?: ProxyRouteResolver;
  douyinCliEnabled?: () => boolean;
  xhsCliEnabled?: () => boolean;
  onOutcome?: (outcome: {
    track: string;
    outcome: 'published' | 'qa_passed' | 'qa_rejected' | 'publish_failed' | 'analytics_up' | 'analytics_flat';
    taskId?: string;
    summary?: string;
  }) => void;
  getSkillPlaybooksHint?: () => string | null;
  onWorldCreated?: (world: CreatorWorld) => void;
}

const SUMMARIES = {
  creator_status: {
    zh: '查询创作者运营状态：自治档位、Cookie 熔断状态、三元人物/器具资产清单与网络分流预检。',
    en: 'Inspects Creator Ops autonomy level, cookie circuit-breaker state, asset readiness, and network split preflight.',
  },
  creator_task: {
    zh: '管理双轨（xhs-coffee / douyin-companion）图文任务生命周期、同步终稿并记录 24h/72h 复盘经验。',
    en: 'Manages dual-track post lifecycle files, syncs finalized images, and writes 24h/72h review lessons.',
  },
  creator_storyboard: {
    zh: '抖音图文总导演：获取纯正向分镜策划指令与 Playbooks，校验并落盘完整 StoryboardContract 到 storyboard.json。',
    en: 'Douyin storyboard director: provides pure-positive director prompt/playbooks and validates/persists StoryboardContract JSON.',
  },
  creator_prompt: {
    zh: '结构化提取护照英文锚点，生成支持动态穿搭槽、遮挡层级与无字留白封面的六段式破次元提示词。',
    en: 'Builds 6-stage prompts with extracted passport cores, dynamic outfits, occlusion hierarchy, and text-free cover mode.',
  },
  creator_qa: {
    zh: '执行「曦 8 维视觉初审」（Vision Sidecar 主通道或独立盲审 JSON 导入），内置单槽位 2 轮精修硬上限。',
    en: 'Runs Xi 8-dimension visual QA (Vision Sidecar or imported blind-review JSON) with a 2-round edit cap per slot.',
  },
  creator_postprocess: {
    zh: '执行本机 Upscayl 无头超分（≤4x，-r WxH 精确封顶）与 Satori 双平台封面中文精排并同步终稿。',
    en: 'Runs local headless Upscayl upscaling (<=4x) and deterministic Satori Chinese cover typography rendering.',
  },
  creator_prepare_review: {
    zh: '硬校验全图 8 维初审与曦视角文案，生成 contact_sheet.png 与一页式 review-pack.html 推主人复审。',
    en: 'Hard-validates 8-dim QA and Xi-POV copy, builds contact_sheet.png + review-pack.html, and notifies owner.',
  },
  creator_publish: {
    zh: '唯一合法发布出口：复核 8 维初审、文案、真实字节哈希、Cookie 熔断、国内直连与主人显式放行票据。',
    en: 'Publishes READY posts after re-verifying 8-dim QA, copy-guard, byte contentHash, preflight, and owner ticket.',
  },
  creator_engage: {
    zh: '执行双平台登录巡检、垂类检索、详情与精准楼中楼评论维护（含活跃窗与敏感评论转人工规则）。',
    en: 'Runs login checks, vertical feed research, and comment replies with active-window and escalation guards.',
  },
  creator_analytics: {
    zh: '汇总已发作品不同角色扮演位与摄影风格的互动权重，反哺下一轮剧本策划。',
    en: 'Computes comparative engagement weights across roleplay and photography styles from published metrics.',
  },
} as const;

export function creatorDefinition(assembly: CreatorAssembly): WorldDefinition<WorldSection> {
  return {
    id: CREATOR_ID,
    get label() {
      const language = assembly.language?.();
      return language === 'zh' || language === 'zh-Hant' ? '创作者运营（抖音 & 小红书）' : 'Creator Ops (Douyin & Xiaohongshu)';
    },
    defaults: () => ({ ...DEFAULT_CREATOR_CONFIG }),
    create: () => {
      const world = new CreatorWorld({
        modelLanguage: assembly.modelLanguage,
        readConfig: assembly.readConfig,
        workspaceDir: assembly.workspaceDir,
        runtimeDir: assembly.runtimeDir,
        ...(assembly.experienceLogFile ? { experienceLogFile: assembly.experienceLogFile } : {}),
        ...(assembly.gate ? { gate: assembly.gate } : {}),
        ...(assembly.getVisionEndpoint ? { getVisionEndpoint: assembly.getVisionEndpoint } : {}),
        ...(assembly.getLocalStyleModel ? { getLocalStyleModel: assembly.getLocalStyleModel } : {}),
        ...(assembly.getXhsLocalStyleModel ? { getXhsLocalStyleModel: assembly.getXhsLocalStyleModel } : {}),
        ...(assembly.getExtraBannedPhrases ? { getExtraBannedPhrases: assembly.getExtraBannedPhrases } : {}),
        ...(assembly.sendOwnerWeChat ? { sendOwnerWeChat: assembly.sendOwnerWeChat } : {}),
        ...(assembly.douyinBrowserPublisher ? { douyinBrowserPublisher: assembly.douyinBrowserPublisher } : {}),
        ...(assembly.creativeCanvasRenderer ? { creativeCanvasRenderer: assembly.creativeCanvasRenderer } : {}),
        ...(assembly.getDouyinGrowthBriefs ? { getDouyinGrowthBriefs: assembly.getDouyinGrowthBriefs } : {}),
        ...(assembly.hydrateDouyinStorySource ? { hydrateDouyinStorySource: assembly.hydrateDouyinStorySource } : {}),
        ...(assembly.markDouyinGrowthConsumed ? { markDouyinGrowthConsumed: assembly.markDouyinGrowthConsumed } : {}),
        ...(assembly.listDouyinStoryPoolCandidates ? { listDouyinStoryPoolCandidates: assembly.listDouyinStoryPoolCandidates } : {}),
        ...(assembly.getDouyinStoryPoolItem ? { getDouyinStoryPoolItem: assembly.getDouyinStoryPoolItem } : {}),
        ...(assembly.updateDouyinStoryPoolStatus ? { updateDouyinStoryPoolStatus: assembly.updateDouyinStoryPoolStatus } : {}),
        ...(assembly.recordDouyinGrowthFeedback ? { recordDouyinGrowthFeedback: assembly.recordDouyinGrowthFeedback } : {}),
        ...(assembly.resolveRoute ? { resolveRoute: assembly.resolveRoute } : {}),
        ...(assembly.douyinCliEnabled ? { douyinCliEnabled: assembly.douyinCliEnabled } : {}),
        ...(assembly.xhsCliEnabled ? { xhsCliEnabled: assembly.xhsCliEnabled } : {}),
        ...(assembly.onOutcome ? { onOutcome: assembly.onOutcome } : {}),
        ...(assembly.getSkillPlaybooksHint ? { getSkillPlaybooksHint: assembly.getSkillPlaybooksHint } : {}),
      });
      assembly.onWorldCreated?.(world);
      return world;
    },
    describe: {
      tools: describeTools(CREATOR_TOOL_DECLS, SUMMARIES),
      events: [],
    },
  };
}

export { readCreatorConfig };
