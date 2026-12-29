/**
 * Companion-level WebUI config group (`companion`) extracted from `core/companion.ts` (Step 3.3).
 */
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import { coreText } from '../i18n/index.ts';
import { SUPPORTED_LANGUAGES } from '../language.ts';
import {
  MAX_AUTONOMOUS_SESSIONS_PER_DAY,
  MAX_AUTONOMOUS_WRITES_PER_SESSION,
  MAX_OPEN_WEB_SESSIONS_PER_DAY,
  MIN_AUTONOMOUS_COOLDOWN_MINUTES,
} from '../proactive/exploration-config.ts';

/** Whether the Chat page shows the context ring; set on the 「习惯」 page. */
export const CONTEXT_RING_KEY = 'companion.contextRing';
/** The `x-options` kind of the app language setting: supported languages, each named in itself. */
export const LANGUAGE_OPTIONS = 'coopanion.language';

/**
 * Coopanion/Solis settings: app language, context ring, round caps, browser action permissions,
 * and autonomous growth controls. Retitled in place when app language changes.
 */
export function companionGroup(language: Language): ConfigGroup {
  const s = coreText(language).settings;
  return {
    id: 'companion',
    owner: 'persona',
    schema: {
      type: 'object',
      title: 'Solis',
      properties: {
        language: { type: 'string', title: s.language.title, description: s.language.description, enum: [...SUPPORTED_LANGUAGES], 'x-options': LANGUAGE_OPTIONS, 'x-hot': true },
        [CONTEXT_RING_KEY]: { type: 'boolean', title: s.contextRing.title, description: s.contextRing.description, 'x-hot': true },
        'rounds.soft': { type: 'integer', title: s.roundsSoft.title, minimum: 1, 'x-suffix': s.roundsSoft.suffix, 'x-hot': false, description: s.roundsSoft.description },
        'rounds.hard': { type: 'integer', title: s.roundsHard.title, minimum: 1, 'x-suffix': s.roundsHard.suffix, 'x-hot': false, description: s.roundsHard.description },
        'companion.workspaceAppendPath': { type: 'string', title: s.workspaceAppendPath.title, description: s.workspaceAppendPath.description, 'x-hot': true },
        'permissions.browser.actions': { type: 'boolean', title: s.selfTime.actions, description: s.selfTime.actionsDescription, 'x-hot': true },
        'permissions.browser.imageGeneration': { type: 'boolean', title: s.selfTime.imageGeneration, description: s.selfTime.imageGenerationDescription, 'x-hot': true },
        'permissions.browser.imageSaving': { type: 'boolean', title: s.selfTime.imageSaving, description: s.selfTime.imageSavingDescription, 'x-hot': true },
        'permissions.browser.mediaUpload': { type: 'boolean', title: s.selfTime.mediaUpload, description: s.selfTime.mediaUploadDescription, 'x-hot': true },
        'permissions.browser.mediaDownload': { type: 'boolean', title: s.selfTime.mediaDownload, description: s.selfTime.mediaDownloadDescription, 'x-hot': true },
        'permissions.browser.douyinAutonomousInteract': {
          type: 'boolean',
          title: language === 'en' ? 'Douyin Autonomous Interact' : '抖音自主轻互动（免弹窗）',
          description: language === 'en'
            ? 'Allow popup-free likes, bookmarks, follows, and public comments on Douyin (still gated by risk-control breaker).'
            : '允许在抖音执行点赞、收藏、关注与公开评论时免弹窗（仍受风控熔断保护）。',
          'x-hot': true,
        },
        'permissions.browser.autonomousInteractSites': {
          type: 'string',
          title: language === 'en' ? 'Autonomous Interact Site Allowlist' : '免弹窗社交互动站点白名单',
          description: language === 'en'
            ? 'Comma-separated allowlist of supported social domains (Douyin, Bilibili, Xiaohongshu, Discord, Bluesky).'
            : '逗号分隔的白名单站点（仅限抖音、B站、小红书、Discord、Bluesky 官方域名）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.enabled': {
          type: 'boolean',
          title: language === 'en' ? 'Heartbeat Autonomous Web Exploration' : '心跳激活自主互联网探索',
          description: language === 'en'
            ? 'Allow heartbeat ticks to wake Solis for bounded autonomous browsing & social exploration when idle (default off).'
            : '允许心跳在空闲或指定时段唤醒 Solis 自主浏览互联网与多平台轻互动（默认关闭）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.scheduledWindows': {
          type: 'string',
          title: language === 'en' ? 'Scheduled Exploration Windows' : '定时探索时段（可选）',
          description: language === 'en'
            ? 'Optional comma-separated HH:MM-HH:MM windows; leave empty to trigger whenever idle all day.'
            : '可选，逗号分隔的 HH:MM-HH:MM 时段；留空表示全天有空闲即可触发。',
          'x-hot': true,
        },
        'companion.autonomousExplore.idleActivateMinutes': {
          type: 'integer',
          title: language === 'en' ? 'Idle Activation Threshold' : '空闲激活阈值',
          minimum: 0,
          maximum: 180,
          'x-suffix': s.selfTime.minutes,
          description: language === 'en'
            ? 'Idle minutes before autonomous exploration may start (0 = no chat-silence wait, trigger whenever not busy; default 15).'
            : '持续空闲多少分钟后允许激活自主探索（0 表示不等待聊天静默，无大任务即可按冷却间隔触发；默认 15 分钟）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.cooldownMinutes': {
          type: 'integer',
          title: language === 'en' ? 'Exploration Cooldown' : '探索触发冷却间隔',
          minimum: MIN_AUTONOMOUS_COOLDOWN_MINUTES,
          maximum: 720,
          'x-suffix': s.selfTime.minutes,
          description: language === 'en'
            ? 'Minimum minutes between two autonomous exploration sessions (default 15, min 5).'
            : '两次自主探索之间的最小间隔分钟数（默认 15 分钟，最低 5 分钟）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.maxSessionsPerDay': {
          type: 'integer',
          title: language === 'en' ? 'Max Exploration Sessions / Day' : '每日探索次数上限',
          minimum: 1,
          maximum: MAX_AUTONOMOUS_SESSIONS_PER_DAY,
          description: language === 'en'
            ? 'Maximum autonomous exploration sessions per local calendar day (default 10, max 200).'
            : '每天最多唤醒多少次自主互联网探索（默认 10 次，最高 200 次）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.maxMinutesPerSession': {
          type: 'integer',
          title: language === 'en' ? 'Single Session Duration Budget' : '单次探索时长预算',
          minimum: 3,
          maximum: 60,
          'x-suffix': s.selfTime.minutes,
          description: language === 'en'
            ? 'Soft duration budget in minutes for each exploration session (default 30).'
            : '单次自主探索的软时长预算（默认 30 分钟）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.maxWritesPerSession': {
          type: 'integer',
          title: language === 'en' ? 'Max Public Interactions / Session' : '单次公开互动上限',
          minimum: 0,
          maximum: MAX_AUTONOMOUS_WRITES_PER_SESSION,
          description: language === 'en'
            ? 'Maximum public likes/bookmarks/follows/comments per session before auto-degrading to read-only (default 4).'
            : '单次探索最多执行多少次公开互动，达到后自动降级为只读（默认 4 次）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.platforms': {
          type: 'string',
          title: language === 'en' ? 'Allowed Exploration Platforms' : '允许探索平台白名单',
          description: language === 'en'
            ? 'Comma-separated allowlist: douyin, bilibili, xiaohongshu, discord, bluesky.'
            : '逗号分隔的平台白名单：douyin, bilibili, xiaohongshu, discord, bluesky。',
          'x-hot': true,
        },
        'companion.autonomousExplore.muteAudio': {
          type: 'boolean',
          title: language === 'en' ? 'Force Mute Browser Audio' : '自主探索强制静音',
          description: language === 'en'
            ? 'Keep browser audio muted during autonomous exploration sessions (default on).'
            : '自主探索打开网页时强制静音，避免突然出声打扰（默认开启）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.allowSocialInteract': {
          type: 'boolean',
          title: language === 'en' ? 'Allow Public Social Interaction' : '允许公开社交互动',
          description: language === 'en'
            ? 'Allow lightweight public interactions on allowlisted sites when browser actions are enabled.'
            : '在开启浏览器互动权限且站点在白名单内时，允许执行轻量公开互动。',
          'x-hot': true,
        },
        'companion.autonomousExplore.openWebEnabled': {
          type: 'boolean',
          title: language === 'en' ? 'Open-Web Free Exploration' : '开放互联网自由探索',
          description: language === 'en'
            ? 'Allow daily curiosity-driven exploration beyond the 5 fixed platforms, including public likes and comments under the shared write budget and safety guards.'
            : '在总开关开启时，每天额外安排不限固定平台的开放网页自由探索，可在共用写预算与安全护栏下进行公开点赞与评论。',
          'x-hot': true,
        },
        'companion.autonomousExplore.openWebMaxSessionsPerDay': {
          type: 'integer',
          title: language === 'en' ? 'Max Open-Web Sessions / Day' : '每日开放探索上限',
          minimum: 0,
          maximum: MAX_OPEN_WEB_SESSIONS_PER_DAY,
          description: language === 'en'
            ? 'Maximum daily open-web free exploration sessions (default 2).'
            : '每天最多安排多少次不限平台的开放互联网自由探索（默认 2 次）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.openWebScheduledWindows': {
          type: 'string',
          title: language === 'en' ? 'Open-Web Scheduled Windows' : '开放探索定时窗口',
          description: language === 'en'
            ? 'Optional comma-separated HH:MM-HH:MM windows for open-web free exploration; leave blank for idle-driven triggering all day.'
            : '可选，逗号分隔的 HH:MM-HH:MM 开放自由探索时段；留空则全天按桌面空闲自动触发。',
          'x-hot': true,
        },
        'companion.autonomousExplore.avoidSleepWindow': {
          type: 'boolean',
          title: language === 'en' ? 'Avoid Nightly Growth Window (02:00–06:00)' : '避开夜间成长与反思时段（02:00–06:00）',
          description: language === 'en'
            ? 'Pause autonomous exploration during 02:00–06:00 so nightly sleep-compute and self-reflection run uninterrupted (default on).'
            : '在凌晨 02:00–06:00 暂停自由浏览，为夜间持续成长整理与自我反思留出安静窗口（默认开启）。',
          'x-hot': true,
        },
        'companion.autonomousExplore.slotPacingEnabled': {
          type: 'boolean',
          title: language === 'en' ? 'Time-Slot Quota Pacing (Morning / Afternoon / Evening)' : '早/午/晚分时段配额分配',
          description: language === 'en'
            ? 'Distribute daily exploration quota across Morning (06-12, 30%), Afternoon (12-18, 35%), and Evening (18-02, 35%) so daytime browsing never exhausts evening quota.'
            : '将每日探索配额按上午（06-12，30%）、下午（12-18，35%）、晚上（18-02，35%）分配，避免白天用光晚上无额度。',
          'x-hot': true,
        },
        'permissions.browser.flowPartitionMode': {
          type: 'string',
          enum: ['shared', 'isolated'],
          title: language === 'en' ? 'Google Flow Browser Partition Mode' : 'Google Flow 浏览器分区模式',
          description: language === 'en'
            ? 'shared reuses the main browser profile via Switch account; isolated uses dedicated persist:google-flow-0..3 partitions.'
            : 'shared 复用主浏览器分区并通过头像菜单切号；isolated 使用独立分区 persist:google-flow-0..3 避免串号。',
          'x-hot': true,
        },
        'companion.growth.enabled': { type: 'boolean', title: s.growth.title, description: s.growth.description, 'x-hot': true },
        'companion.growth.autoApply': { type: 'boolean', title: s.growth.autoApply, description: s.growth.autoApplyDescription, 'x-hot': true },
        'companion.growth.everyDays': { type: 'integer', title: s.growth.every, minimum: 1, maximum: 60, 'x-suffix': s.growth.days, description: s.growth.everyDescription, 'x-hot': true },
        'companion.growth.idleLearning.enabled': { type: 'boolean', title: language === 'en' ? 'Idle Autonomous Learning' : '空闲期自主学习与探索', description: language === 'en' ? 'Allow silent read-only RSS & Route B web discovery during idle time (default off).' : '仅在确认空闲且无高负载时执行静默只读 RSS 与路线 B 自主探索（默认关闭）。', 'x-hot': true },
        'companion.growth.idleLearning.intervalMinutes': { type: 'integer', title: language === 'en' ? 'Daytime Check Interval' : '白天巡检间隔', minimum: 2, maximum: 240, 'x-suffix': s.selfTime.minutes, 'x-hot': true, description: language === 'en' ? 'Minutes between daytime idle learning checks (default 10).' : '白天每隔多少分钟检查一次空闲学习条件（默认 10 分钟）。' },
        'companion.growth.idleLearning.nightBoostEnabled': { type: 'boolean', title: language === 'en' ? 'Night-Study Boost (02:00–08:00)' : '夜间静默加速学习（02:00–08:00）', description: language === 'en' ? 'Accelerate silent background learning during 02:00–08:00 (pauses 03:25–04:00 for sleep compute/retrain).' : '夜间 02:00–08:00 自动加速静默学习（仅 03:25–04:00 礼让睡眠整理与重训）。', 'x-hot': true },
        'companion.growth.idleLearning.nightBoostIntervalMinutes': { type: 'integer', title: language === 'en' ? 'Night Boost Interval' : '夜间加速巡检间隔', minimum: 2, maximum: 60, 'x-suffix': s.selfTime.minutes, 'x-hot': true, description: language === 'en' ? 'Minutes between checks during night-boost hours (default 5).' : '夜间加速时段每隔多少分钟巡检一次（默认 5 分钟）。' },
        'companion.growth.idleLearning.minIdleSeconds': { type: 'integer', title: language === 'en' ? 'Idle Trigger Threshold (sec)' : '空闲触发阈值（秒）', minimum: 30, maximum: 3600, 'x-hot': true, description: language === 'en' ? 'Minimum keyboard/mouse idle seconds before background learning starts (default 180s).' : '离开键鼠多少秒后允许启动后台静默学习（默认 180 秒）。' },
        'companion.growth.idleLearning.maxDailyRuns': { type: 'integer', title: language === 'en' ? 'Max Daily Learning Runs' : '每日自主学习上限', minimum: 1, maximum: 48, 'x-hot': true, description: language === 'en' ? 'Maximum autonomous exploration runs per local day (default 24).' : '每日最多执行多少次空闲自主学习（默认 24 次，硬上限 48）。' },
        'companion.growth.idleLearning.autonomousDiscoveryEnabled': { type: 'boolean', title: language === 'en' ? 'Route B Autonomous Web Discovery' : '路线 B 公网自主发现与试用入库', description: language === 'en' ? 'Discover new high-SNR articles & RSS feeds from curiosity keywords/outbound links (probation trust=65, auto-promote on sustained pass).' : '顺着兴趣关键词与优质外链自动发现新文章与 RSS（初始信誉分 65 试用收录、连续高分自动晋升）。', 'x-hot': true },
        'companion.growth.idleLearning.maxNewSourcesPerDay': { type: 'integer', title: language === 'en' ? 'Max New Discovered Domains / Day' : '每日自动收录新站上限', minimum: 0, maximum: 10, 'x-hot': true, description: language === 'en' ? 'Maximum newly discovered domains auto-registered per day (default 2).' : '每天最多自动以试用态收录多少个新发现的网站/RSS（默认 2 个）。' },
        'companion.growth.idleLearning.tier2SamplingEnabled': { type: 'boolean', title: language === 'en' ? 'Tier-2 Read-Only Visual & Meme Sampling' : 'Tier-2 只读视觉审美与热梗观察（G3）', description: language === 'en' ? 'Sample registered Tier-2 read-only sources every 4h for Aesthetic Recipes (Anime Studio) and L3 36h quarantined memes.' : '每 4 小时对已注册的 Tier-2 隔离源执行一次只读采样：提取审美配方反哺生图，热梗强制进入 L3 36 小时冷静池。', 'x-hot': true },
        'companion.growth.idleLearning.communityDenylistUrl': { type: 'string', title: language === 'en' ? 'Community Denylist URL (uBlacklist)' : '社区黑名单底表 URL（uBlacklist）', description: language === 'en' ? 'Weekly SHA-256 synced read-only uBlacklist content-farm denylist.' : '每周增量 SHA-256 同步的只读内容农场/营销号黑名单订阅地址。', 'x-hot': true },
        'companion.growth.idleLearning.searxngUrl': { type: 'string', title: language === 'en' ? 'Optional SearXNG URL' : '可选本地 SearXNG 搜索地址', description: language === 'en' ? 'Optional self-hosted SearXNG endpoint for Route B web search (leave blank to use built-in zero-key adapters).' : '可选自建 SearXNG 地址（留空则自动使用内置免 Key 通道）。', 'x-hot': true },
      },
    },
  };
}
