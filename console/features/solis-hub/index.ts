/**
 * Solis Hub — 5-panel consolidated management view (Steps 3.4 & W4):
 *   1. 能力与轨道总控 (7 dormant switches + 4 business track switches + 5 browser action permissions via /api/config)
 *   2. 成长库审批屏 (Continuous Growth proposals, recent interest nodes & Tier-2 via memory:hindsight panel)
 *   3. 生图与发布状态 (Live browser, creator, and desensitized WeChat status via world:* status panels)
 *   4. 语音与人设 (Solis Voice health/status via world:streamvoice panel + quick links)
 *   5. 运行与用量 (Core status, 7d usage, proactive/pomodoro & alarms via /api/status, /api/usage & panels)
 *
 * Strictly communicates with Core over the public WebUI HTTP API only.
 */
import { fetchManifest, get, invokePanel, pickPath, post } from '../../base/api.ts';
import { LANGUAGE } from '../../base/language.ts';
import type { Page, PageContext } from '../../base/page.ts';
import { intro } from '../intro.ts';
import {
  AUTONOMOUS_EXPLORE_PLATFORM_META,
  AUTONOMOUS_EXPLORE_PLATFORMS,
  DEFAULT_AUTONOMOUS_EXPLORE,
  MAX_AUTONOMOUS_WRITES_PER_SESSION,
  MAX_OPEN_WEB_SESSIONS_PER_DAY,
} from '../../../core/proactive/exploration-config.ts';

interface ConfigGroupReply {
  group: { id: string };
  values: Record<string, unknown>;
}

interface StatusReply {
  displayName?: string;
  loop?: { paused?: boolean; estTokens?: number; phase?: { state?: string } };
  modelConnection?: { ready?: boolean; name?: string; model?: string };
}

export interface UsageReply {
  currency?: string;
  totals?: {
    promptTokens?: number;
    completionTokens?: number;
    cost?: number;
    calls?: number;
  };
}

export interface FilterRuleProposalItem {
  id: string;
  proposal_type?: string;
  payload_json?: string;
  rationale?: string;
  evidence_count?: number;
}

export interface GrowthDiaryNode {
  id: string;
  topic?: string;
  source_url?: string;
  quarantined?: boolean | number;
  status?: string;
}

export interface GrowthFunnelHealthMetric {
  key: string;
  labelZh: string;
  labelEn: string;
  value48h: number;
  status: 'green' | 'yellow' | 'red';
  detailZh?: string;
  detailEn?: string;
}

export interface EpisodicDraftItem {
  id: string;
  kind: string;
  polarity: 'negative' | 'positive';
  surface: string;
  confidence: number;
  sanitizedContext: string;
  badUtterance?: string;
  suggestedRewrite?: string;
  draftedBy?: 'user' | 'sleep_compute';
  status: string;
}

export interface ContinuousGrowthDashboard {
  diary?: GrowthDiaryNode[];
  aestheticRecipes?: unknown[];
  pendingRuleProposals?: FilterRuleProposalItem[];
  customFilterKeywords?: string[];
  episodicPendingCount?: number;
  episodicDrafts?: EpisodicDraftItem[];
  selfEvolutionProfile?: { version?: number; updatedAt?: string; snapshots?: unknown[] };
  skillPlaybooks?: Array<{ id: string; domain: string; title: string; helpfulCount?: number }>;
  lastCanaryReport?: { passed?: boolean; passedCases?: number; totalCases?: number; failedCases?: number } | null;
  lastDigest?: {
    date?: string;
    reflections?: { reflectionsCreated?: number };
    lexicon?: { promoted?: number; activeCounts?: { positive?: number; neutral?: number; negative?: number } };
    skillPlaybooks?: { added?: number; updated?: number; totalActive?: number };
    episodicSignals?: { autoDraftedRewrites?: number; promotedToStyleFeedback?: number };
  } | null;
  funnelHealth?: GrowthFunnelHealthMetric[];
  schedulersActive?: boolean;
}

export interface WorldMountState {
  browser: boolean;
  creator: boolean;
  wechat: boolean;
  proactive: boolean;
  voice: boolean;
  notice: boolean;
}

export interface BrowserStatusSnapshot {
  open?: boolean;
  url?: string;
  busy?: boolean;
  chatgptImageEnabled?: boolean;
  googleFlowEnabled?: boolean;
  flowPartitionMode?: 'shared' | 'isolated';
  permissions?: {
    actions?: boolean;
    imageGeneration?: boolean;
    imageSaving?: boolean;
    mediaUpload?: boolean;
    mediaDownload?: boolean;
    douyinDirectPublish?: boolean;
    douyinAutonomousInteract?: boolean;
  };
  geminiExcludedCount?: number;
}

export interface CreatorStatusSnapshot {
  enabled?: boolean;
  autonomyLevel?: string;
  douyinAutonomousPublish?: boolean;
  douyinMaxPostsPerDay?: number;
  douyinAccountName?: string;
  douyinCliEnabled?: boolean;
  douyinCliPolicy?: Record<string, string>;
  xhsCliEnabled?: boolean;
  xhsCliPolicy?: Record<string, string>;
  xhsTrackEnabled?: boolean;
  activeTaskCount?: number;
  activeTasks?: Array<{
    taskId: string;
    track: string;
    status: string;
    topic?: string;
    updatedAt?: string;
  }>;
}

export interface WeChatStatusSnapshot {
  enabled?: boolean;
  replicaBundleId?: string;
  allowedPrivateCount?: number;
  allowedGroupCount?: number;
  requireSendApproval?: boolean;
  requireGroupMention?: boolean;
  muted?: boolean;
  mutedCount?: number;
}

export interface ProactiveStatusSnapshot {
  enabled?: boolean;
  heartbeatRange?: string;
  quietHours?: string | null;
  nextWakeAt?: string | null;
  pomodoro?: {
    active?: boolean;
    label?: string;
    remainingMinutes?: number;
  } | null;
  autonomousExplore?: {
    enabled?: boolean;
    sessionsToday?: number;
    maxSessionsPerDay?: number;
    openWebEnabled?: boolean;
    openWebSessionsToday?: number;
    openWebMaxSessionsPerDay?: number;
    lastStartedAt?: string | null;
    lastTriggerKind?: string | null;
    lastMode?: string | null;
    nextEligibleAt?: string | null;
  } | null;
}

export interface AlarmsStatusSnapshot {
  timezone?: string;
  alarms?: Array<{
    id?: string;
    at?: string;
    note?: string;
    daily?: boolean;
  }>;
}

export interface AffectStatusSnapshot {
  enabled?: boolean;
  sensitivity?: 'low' | 'normal' | 'high';
  sharpTongueWhenUpset?: boolean;
  sharpTongueActive?: boolean;
  linkTouchInput?: boolean;
  realtimeTouchVoice?: boolean;
  behaviorMode?: string;
  baselineSummary?: string;
  ambient?: { expression?: string; intensity?: number; tag?: string } | null;
  emotions?: Array<{
    id?: string;
    kind?: string;
    label?: string;
    intensity?: number;
    remainingMinutes?: number;
    expression?: string;
    reason?: string;
  }>;
  unresolved?: Array<{
    id?: string;
    kind?: string;
    label?: string;
    remainingDays?: number;
    reason?: string;
    repairCount?: number;
  }>;
}

export function resolveWorldMountState(providerIds: Iterable<string>): WorldMountState {
  const set = new Set(providerIds);
  return {
    browser: set.has('world:browser'),
    creator: set.has('world:creator'),
    wechat: set.has('world:wechat'),
    proactive: set.has('world:proactive'),
    voice: set.has('world:streamvoice'),
    notice: set.has('world:coopanion'),
  };
}

export function safeUrlHost(rawUrl: string | undefined): string {
  if (!rawUrl || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.hostname || rawUrl.trim();
  } catch {
    return rawUrl.trim().slice(0, 60);
  }
}

export function isSafeHttpUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatCreatorAndBrowserSummary(params: {
  mounts: Pick<WorldMountState, 'browser' | 'creator' | 'wechat'>;
  browser?: BrowserStatusSnapshot | null;
  creator?: CreatorStatusSnapshot | null;
  wechat?: WeChatStatusSnapshot | null;
  chatgptImageEnabled?: boolean;
  googleFlowEnabled?: boolean;
  douyinCliEnabled?: boolean;
  xhsCliEnabled?: boolean;
  en?: boolean;
}): {
  browserLine: string;
  creatorLine: string;
  wechatLine: string;
  activeTasks: Array<{ taskId: string; track: string; status: string; topic: string }>;
} {
  const en = params.en === true;
  const chatgptOn = (params.browser?.chatgptImageEnabled ?? params.chatgptImageEnabled) === true;
  const flowOn = (params.browser?.googleFlowEnabled ?? params.googleFlowEnabled) === true;
  const webImageChannels = flowOn
    ? (chatgptOn
      ? (en ? 'Google Flow (Primary) + Gemini Fallback + ChatGPT' : 'Google Flow（首选）+ Gemini 兜底 + ChatGPT')
      : (en ? 'Google Flow (Primary) + Gemini Fallback' : 'Google Flow（首选）+ Gemini 兜底'))
    : (chatgptOn
      ? (en ? 'Gemini + ChatGPT' : 'Gemini + ChatGPT 网页生图')
      : (en ? 'Gemini (ChatGPT dormant)' : 'Gemini（ChatGPT 生图休眠）'));

  let browserLine: string;
  if (!params.mounts.browser) {
    browserLine = en
      ? `Browser: Unmounted · Web Image: ${webImageChannels}`
      : `浏览器：未挂载 · 网页生图通道：${webImageChannels}`;
  } else {
    const b = params.browser;
    const host = safeUrlHost(b?.url);
    const windowText = b?.open
      ? (host ? (en ? `Open (${host})` : `已打开（${host}）`) : (en ? 'Open' : '已打开'))
      : (en ? 'Closed' : '已关闭');
    const busyText = b?.busy ? (en ? ' · Busy' : ' · 任务进行中') : '';
    browserLine = en
      ? `Browser: ${windowText}${busyText} · Web Image: ${webImageChannels}`
      : `浏览器：${windowText}${busyText} · 网页生图通道：${webImageChannels}`;
  }

  let creatorLine: string;
  const activeTasks: Array<{ taskId: string; track: string; status: string; topic: string }> = [];
  if (!params.mounts.creator) {
    creatorLine = en ? 'Creator Ops: Unmounted' : '创作者运营：未挂载';
  } else {
    const c = params.creator;
    const account = c?.douyinAccountName?.trim() || '@肥鱼本鱼';
    const autonomy = c?.autonomyLevel || 'L1';
    const douyinAuto = c?.douyinAutonomousPublish === true ? (en ? 'ON' : '开启') : (en ? 'OFF' : '关闭');
    const xhsOn = c?.xhsTrackEnabled !== false ? (en ? 'ON' : '开启') : (en ? 'OFF' : '关闭');
    const count = c?.activeTaskCount ?? c?.activeTasks?.length ?? 0;
    const cliOn = (c?.douyinCliEnabled ?? params.douyinCliEnabled) === true;
    const cliPolicyPub = typeof c?.douyinCliPolicy?.publish === 'string' ? c.douyinCliPolicy.publish : '';
    const cliSuffix = cliOn
      ? (en
        ? ` · Douyin CLI: ON${cliPolicyPub ? ` (${cliPolicyPub})` : ''}`
        : ` · 抖音 CLI：已启用${cliPolicyPub ? `（${cliPolicyPub}）` : ''}`)
      : '';
    const xhsCliOn = (c?.xhsCliEnabled ?? params.xhsCliEnabled) === true;
    const xhsCliPolicyPub = typeof c?.xhsCliPolicy?.publish === 'string' ? c.xhsCliPolicy.publish : '';
    const xhsCliSuffix = xhsCliOn
      ? (en
        ? ` · XHS CLI: ON${xhsCliPolicyPub ? ` (${xhsCliPolicyPub})` : ''}`
        : ` · 小红书 CLI：已启用${xhsCliPolicyPub ? `（${xhsCliPolicyPub}）` : ''}`)
      : '';
    creatorLine = en
      ? `Creator Ops (${account}): Autonomy ${autonomy} · Douyin auto-publish: ${douyinAuto} · XHS track: ${xhsOn} · Active tasks: ${count}${cliSuffix}${xhsCliSuffix}`
      : `创作者运营（${account}）：自主等级 ${autonomy} · 抖音自主发布：${douyinAuto} · 小红书轨道：${xhsOn} · 进行中任务：${count}${cliSuffix}${xhsCliSuffix}`;
    for (const t of (c?.activeTasks ?? []).slice(0, 3)) {
      activeTasks.push({
        taskId: t.taskId,
        track: t.track,
        status: t.status,
        topic: t.topic || '',
      });
    }
  }

  let wechatLine: string;
  if (!params.mounts.wechat) {
    wechatLine = en ? 'WeChat: Unmounted' : '微信独立通道：未挂载';
  } else {
    const w = params.wechat;
    const replica = w?.replicaBundleId?.trim() || (en ? 'unconfigured' : '未配置');
    const priv = w?.allowedPrivateCount ?? 0;
    const grp = w?.allowedGroupCount ?? 0;
    const muted = w?.muted ? (en ? ` · Muted (${w.mutedCount ?? 1})` : ` · 静默中（${w.mutedCount ?? 1}）`) : '';
    wechatLine = en
      ? `WeChat (${replica}): Private whitelist ${priv} · Group whitelist ${grp}${muted}`
      : `微信独立通道（${replica}）：私聊白名单 ${priv} 个 · 群聊白名单 ${grp} 个${muted}`;
  }

  return { browserLine, creatorLine, wechatLine, activeTasks };
}

export function summarizeGrowthDashboard(growth: ContinuousGrowthDashboard): {
  pendingProposals: number;
  recentNodes: number;
  aestheticRecipes: number;
  quarantinedMemes: number;
} {
  const diary = Array.isArray(growth.diary) ? growth.diary : [];
  return {
    pendingProposals: Array.isArray(growth.pendingRuleProposals) ? growth.pendingRuleProposals.length : 0,
    recentNodes: diary.length,
    aestheticRecipes: Array.isArray(growth.aestheticRecipes) ? growth.aestheticRecipes.length : 0,
    quarantinedMemes: diary.filter((node) => Boolean(node?.quarantined)).length,
  };
}

export function formatProposalLabel(proposal: FilterRuleProposalItem): string {
  let detail = '';
  if (typeof proposal.payload_json === 'string' && proposal.payload_json.trim()) {
    try {
      const parsed = JSON.parse(proposal.payload_json) as Record<string, unknown>;
      const candidate = parsed.keyword ?? parsed.pattern ?? parsed.domain ?? parsed.rule ?? parsed.term;
      if (typeof candidate === 'string' && candidate.trim()) detail = candidate.trim();
    } catch { /* fallback to proposal_type / id */ }
  }
  const head = [proposal.proposal_type, detail || proposal.id].filter(Boolean).join(': ');
  return proposal.rationale ? `${head} — ${proposal.rationale}` : head;
}

export function summarizeUsageTotals(usage: UsageReply | null | undefined): {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  costText: string;
  currency: string;
} {
  const totals = usage?.totals;
  return {
    calls: totals?.calls ?? 0,
    promptTokens: totals?.promptTokens ?? 0,
    completionTokens: totals?.completionTokens ?? 0,
    costText: typeof totals?.cost === 'number' ? totals.cost.toFixed(4) : '0.0000',
    currency: usage?.currency ?? '',
  };
}

export interface VoiceStateSnapshot {
  enabled?: boolean;
  voice?: string;
  voiceName?: string;
  speaking?: boolean;
  backend?: string;
  endpoint?: string;
  healthy?: boolean | null;
  healthError?: string | null;
}

export function formatVoiceStatusSummary(
  voice: VoiceStateSnapshot | null | undefined,
  en = false,
): {
  mounted: boolean;
  healthTone: 'on' | 'off';
  healthLabel: string;
  summary: string;
  errorDetail: string | null;
} {
  if (!voice) {
    return {
      mounted: false,
      healthTone: 'off',
      healthLabel: en ? 'Not mounted' : '未挂载',
      summary: en ? 'Solis Voice panel not mounted yet.' : '本地语音模块当前未挂载或处于关闭状态。',
      errorDetail: null,
    };
  }
  const voiceId = String(voice.voiceName ?? voice.voice ?? 'n1t2');
  const endpoint = typeof voice.endpoint === 'string' && voice.endpoint.trim()
    ? voice.endpoint.trim().replace(/^https?:\/\//, '')
    : '127.0.0.1:9882';
  const online = voice.healthy === true;
  const offline = voice.healthy === false;
  const healthLabel = online
    ? (en ? 'MLX 9882 Online' : 'MLX 9882 在线')
    : offline
      ? (en ? 'MLX 9882 Offline' : 'MLX 9882 离线')
      : (en ? 'MLX 9882 Unknown' : 'MLX 9882 待检测');
  const summary = en
    ? `Solis Voice: ${voice.enabled === true ? 'Active' : 'Off'} · Voice: ${voiceId} · State: ${voice.speaking === true ? 'Speaking' : 'Idle'} · Endpoint: ${endpoint}`
    : `Solis 本地语音：${voice.enabled === true ? '已启用' : '关闭'} · 音色：${voiceId} · 状态：${voice.speaking === true ? '播报中' : '待命'} · 服务：${endpoint}`;
  const errorDetail = offline && typeof voice.healthError === 'string' && voice.healthError.trim()
    ? voice.healthError.trim()
    : null;
  return {
    mounted: true,
    healthTone: online ? 'on' : 'off',
    healthLabel,
    summary,
    errorDetail,
  };
}

const isEn = LANGUAGE === 'en';
const T = {
  nav: isEn ? 'Solis Hub' : '总控台',
  title: isEn ? 'Solis Control Hub' : 'Solis 总控台',
  capTitle: isEn ? '1. Capabilities & Tracks' : '1. 能力与轨道总控',
  macTitle: isEn ? 'Mac Local Control & Authorized Folders' : '本机控制与授权目录',
  growthTitle: isEn ? '2. Growth & Curated Memory' : '2. 成长库审批屏',
  creatorTitle: isEn ? '3. Image & Publishing Status' : '3. 生图与发布状态',
  voiceTitle: isEn ? '4. Voice & Persona' : '4. 语音与人设',
  affectTitle: isEn ? '5. Affect & Inner State' : '5. 情感与内心状态',
  runtimeTitle: isEn ? '6. Runtime & Usage (7d)' : '6. 运行与用量（近 7 天）',
  refresh: isEn ? 'Refresh' : '刷新',
  approve: isEn ? 'Approve' : '通过',
  reject: isEn ? 'Reject' : '拒绝',
  saved: isEn ? 'Saved' : '已保存',
  unmountedHint: isEn
    ? 'Unmounted: switch to Advanced mode (bottom-left) → Worlds to enable.'
    : '未挂载：请在设置页左下角切到高级模式 → Worlds 启用。',
};

const CAP_KEYS: ReadonlyArray<{ key: string; label: string; defaultValue?: boolean }> = [
  { key: 'features.macControl', label: isEn ? 'Mac Local Control (L1–L3)' : 'Mac 本机控制（L1–L3 个人助手）', defaultValue: true },
  { key: 'features.googleFlow', label: isEn ? 'Google Flow Image & Video (4x Pro)' : 'Google Flow 生图与生视频（4×Pro，默认休眠）' },
  { key: 'features.douyinCli', label: isEn ? 'Douyin Full-Lifecycle CLI' : '抖音个人号全链路 CLI（默认休眠）' },
  { key: 'features.xhsCli', label: isEn ? 'Xiaohongshu Full-Lifecycle CLI' : '小红书全链路 CLI（默认休眠）' },
  { key: 'features.chatgptImage', label: isEn ? 'ChatGPT Web Image' : 'ChatGPT 网页生图（默认休眠）' },
  { key: 'features.animeStudio', label: isEn ? 'ComfyUI Anime Studio' : 'ComfyUI 动漫工作室（默认休眠）' },
  { key: 'features.desktopCua', label: isEn ? 'Desktop CUA Control' : '桌面键鼠操控 CUA（默认休眠）' },
  { key: 'features.opencodeAgent', label: isEn ? 'OpenCode Agent' : 'OpenCode 编程代理（默认休眠）' },
  { key: 'features.codexAgent', label: isEn ? 'Codex Agent' : 'Codex 编程代理（默认休眠）' },
  { key: 'features.petSyllableSound', label: isEn ? 'Pet Syllable Sound' : '桌宠内置音节声（默认休眠）' },
  { key: 'features.opencodeGuestAvatar', label: isEn ? 'OpenCode Guest Avatar' : 'OpenCode 桌面客串形象（默认休眠）' },
];

const MAC_QUICK_DIRS: readonly string[] = ['~/Desktop', '~/Documents', '~/Downloads'];

function parseStringList(raw: unknown, fallback: readonly string[] = []): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x ?? '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  }
  return [...fallback];
}

const TRACK_KEYS: ReadonlyArray<{
  groupId: 'world:creator' | 'world:wechat';
  key: string;
  label: string;
  defaultValue: boolean;
}> = [
  {
    groupId: 'world:creator',
    key: 'worlds.creator.douyinAutonomousPublish',
    label: isEn ? 'Douyin Autonomous Publish' : '抖音自主发布（douyin-companion）',
    defaultValue: false,
  },
  {
    groupId: 'world:creator',
    key: 'worlds.creator.tracks.xhs.enabled',
    label: isEn ? 'Xiaohongshu Track (xhs-coffee)' : '小红书轨道（xhs-coffee）',
    defaultValue: true,
  },
  {
    groupId: 'world:wechat',
    key: 'worlds.wechat.requireSendApproval',
    label: isEn ? 'WeChat Send Confirmation' : '微信发消息气泡确认',
    defaultValue: true,
  },
  {
    groupId: 'world:wechat',
    key: 'worlds.wechat.requireGroupMention',
    label: isEn ? 'WeChat Group @Mention Only' : '微信群聊仅 @ 唤醒',
    defaultValue: true,
  },
];

const BROWSER_PERM_KEYS: ReadonlyArray<{
  key: string;
  label: string;
  defaultValue: boolean;
}> = [
  { key: 'permissions.browser.actions', label: isEn ? 'Browser Social Actions' : '浏览器常规互动', defaultValue: false },
  { key: 'permissions.browser.imageGeneration', label: isEn ? 'Web Image Generation' : '网页生图（Gemini / ChatGPT）', defaultValue: true },
  { key: 'permissions.browser.imageSaving', label: isEn ? 'Save Generated Images' : '保存生成图片到本地', defaultValue: true },
  { key: 'permissions.browser.mediaUpload', label: isEn ? 'Media Upload' : '素材上传至创作者后台', defaultValue: true },
  { key: 'permissions.browser.mediaDownload', label: isEn ? 'Media Download' : '素材下载到本地', defaultValue: true },
  {
    key: 'permissions.browser.douyinAutonomousInteract',
    label: isEn
      ? 'Douyin Autonomous Interact (signed-in Douyin only; OFF restores per-action confirmation for likes/favorites/follows/top-level comments)'
      : '抖音自主刷看互动（仅对已登录授权抖音号生效，关闭后点赞/收藏/关注/顶层评论恢复逐次确认）',
    defaultValue: true,
  },
];

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal, router } = ctx;
  const opts = { signal };
  root.classList.add('solis-hub');

  const refreshBtn = ui.button(T.refresh, { size: 'sm', onClick: () => void loadAll() });
  root.append(intro(ui, T.title, { actions: [refreshBtn] }));

  // 1. Capabilities, Tracks & Browser Permissions
  const capSheet = ui.sheet({ title: T.capTitle });
  const capList = ui.h('div', 'solis-hub-list');
  const trackList = ui.h('div', 'solis-hub-list');
  const browserPermList = ui.h('div', 'solis-hub-list');
  const capMsg = ui.msgline('');
  capSheet.body.append(capList, trackList, browserPermList, capMsg);

  // 1b. Mac Local Control & Authorized Folders
  const macSheet = ui.sheet({ title: T.macTitle });
  const macBody = ui.h('div', 'solis-hub-list');
  const macMsg = ui.msgline('');
  macSheet.body.append(macBody, macMsg);

  // 2. Growth Approval
  const growthSheet = ui.sheet({ title: T.growthTitle });
  const growthBody = ui.h('div', 'solis-hub-list');
  growthSheet.body.append(growthBody);

  // 3. Creator & Image Status
  const creatorSheet = ui.sheet({ title: T.creatorTitle });
  const creatorBody = ui.h('div', 'solis-hub-list');
  creatorSheet.body.append(creatorBody);

  // 4. Voice & Persona
  const voiceSheet = ui.sheet({ title: T.voiceTitle });
  const voiceBody = ui.h('div', 'solis-hub-list');
  const voiceMsg = ui.msgline('');
  const voiceActions = ui.rowbar();
  let activeVoiceProviderId: string | null = null;
  const previewVoiceBtn = ui.button(isEn ? 'Preview Voice' : '试听语音', {
    size: 'sm',
    onClick: async () => {
      if (!activeVoiceProviderId) {
        voiceMsg.textContent = isEn ? 'Solis Voice panel is not mounted.' : '本地语音模块未挂载，无法试听。';
        voiceMsg.classList.add('bad');
        return;
      }
      try {
        voiceMsg.textContent = isEn ? 'Sending preview to MLX 9882...' : '正在通过本地 MLX 9882 试听…';
        voiceMsg.classList.remove('bad');
        const res = await invokePanel<{ ok?: boolean; cancelled?: boolean; error?: string; ms?: number }>(
          activeVoiceProviderId,
          'stream',
          'preview',
          ['你好，我是曦，本地语音已经就绪。'],
          opts,
        );
        if (res?.ok === false) {
          voiceMsg.textContent = res.error
            || (res.cancelled
              ? (isEn ? 'Preview cancelled.' : '试听已取消。')
              : (isEn ? 'Preview failed.' : '试听失败。'));
          voiceMsg.classList.add('bad');
        } else {
          voiceMsg.textContent = isEn ? 'Preview played.' : '已完成试听播报。';
          voiceMsg.classList.remove('bad');
        }
      } catch (err) {
        voiceMsg.textContent = err instanceof Error ? err.message : String(err);
        voiceMsg.classList.add('bad');
      }
    },
  });
  voiceActions.append(
    previewVoiceBtn,
    ui.button(isEn ? 'Voice Settings' : '语音输入设置', { size: 'sm', onClick: () => router.navigate(['voice']) }),
    ui.button(isEn ? 'System Prompts' : '曦人设与系统提示词', { size: 'sm', onClick: () => router.navigate(['prompts']) }),
  );
  voiceSheet.body.append(voiceBody, voiceMsg, voiceActions);

  // 5. Affect & Inner State
  const affectSheet = ui.sheet({ title: T.affectTitle });
  const affectBody = ui.h('div', 'solis-hub-list');
  const affectMsg = ui.h('p', 'home-note');
  const affectActions = ui.rowbar();
  const runAffectAction = async (method: 'reset' | 'clearUnresolved' | 'setPreset', args: unknown[], okText: string): Promise<void> => {
    affectMsg.textContent = isEn ? 'Updating...' : '处理中…';
    try {
      await invokePanel('world:affect', 'status', method, args, opts);
      affectMsg.textContent = okText;
      await loadAll();
    } catch (err) {
      affectMsg.textContent = err instanceof Error ? err.message : String(err);
    }
  };
  affectActions.append(
    ui.button(isEn ? 'Reset' : '重置', { size: 'sm', onClick: () => { void runAffectAction('reset', [], isEn ? 'Reset to calm baseline.' : '已重置'); } }),
    ui.button(isEn ? 'Clear Knots' : '清结', { size: 'sm', onClick: () => { void runAffectAction('clearUnresolved', [], isEn ? 'Cleared unresolved knots.' : '已清结'); } }),
    ui.button(isEn ? 'Calm' : '平静', { size: 'sm', onClick: () => { void runAffectAction('setPreset', ['calm'], isEn ? 'Preset: calm' : '已切平静'); } }),
    ui.button(isEn ? 'Happy' : '开心', { size: 'sm', onClick: () => { void runAffectAction('setPreset', ['happy'], isEn ? 'Preset: happy' : '已切开心'); } }),
    ui.button(isEn ? 'Jealous' : '吃醋', { size: 'sm', onClick: () => { void runAffectAction('setPreset', ['jealous'], isEn ? 'Preset: jealous' : '已切吃醋'); } }),
    ui.button(isEn ? 'Angry' : '生气', { size: 'sm', onClick: () => { void runAffectAction('setPreset', ['angry'], isEn ? 'Preset: angry' : '已切生气'); } }),
    ui.button(isEn ? 'Sad' : '难过', { size: 'sm', onClick: () => { void runAffectAction('setPreset', ['sad'], isEn ? 'Preset: sad' : '已切难过'); } }),
  );
  affectSheet.body.append(affectBody, affectMsg, affectActions);

  // 6. Runtime, Proactive & Usage
  const runtimeSheet = ui.sheet({ title: T.runtimeTitle });
  const runtimeBody = ui.h('div', 'solis-hub-list');
  const runtimeActions = ui.rowbar();
  runtimeActions.append(
    ui.button(isEn ? 'Usage & Cost' : '用量与成本详情', { size: 'sm', onClick: () => router.navigate(['cost']) }),
    ui.button(isEn ? 'Chat' : '对话', { size: 'sm', onClick: () => router.navigate(['chat']) }),
  );
  runtimeSheet.body.append(runtimeBody, runtimeActions);

  root.append(capSheet.el, macSheet.el, growthSheet.el, creatorSheet.el, voiceSheet.el, affectSheet.el, runtimeSheet.el);

  const loadAll = async (): Promise<void> => {
    const [cfgRes, statusRes, usageRes, manifestRes] = await Promise.allSettled([
      get<{ groups?: ConfigGroupReply[] }>('/api/config', opts),
      get<StatusReply>('/api/status', opts),
      get<UsageReply>('/api/usage?bucket=day&days=7', opts),
      fetchManifest(opts),
    ]);
    if (signal.aborted) return;

    const providers = manifestRes.status === 'fulfilled' ? (manifestRes.value?.providers ?? []) : [];
    const mounts = resolveWorldMountState(providers.map((p) => p.id));

    const hasPanel = (providerId: string, panelId: string): boolean =>
      providers.some((p) => p.id === providerId && p.panels?.some((panel) => panel.id === panelId));

    const memoryPage = providers.find((p) => p.kind === 'memory' && p.panels?.some((panel) => panel.id === 'hindsight'));
    const voicePage = providers.find((p) => p.id === 'world:streamvoice' && p.panels?.some((panel) => panel.id === 'stream'));
    activeVoiceProviderId = voicePage?.id ?? null;

    const affectMounted = hasPanel('world:affect', 'status');
    const [growthRes, voiceRes, browserRes, creatorRes, wechatRes, proactiveRes, alarmsRes, affectRes] = await Promise.allSettled([
      memoryPage
        ? invokePanel<ContinuousGrowthDashboard | null>(memoryPage.id, 'hindsight', 'continuous-growth-dashboard', [], opts)
        : Promise.resolve(null),
      voicePage
        ? invokePanel<VoiceStateSnapshot | null>(voicePage.id, 'stream', 'state', [], opts)
        : Promise.resolve(null),
      mounts.browser && hasPanel('world:browser', 'status')
        ? invokePanel<BrowserStatusSnapshot | null>('world:browser', 'status', 'state', [], opts)
        : Promise.resolve(null),
      mounts.creator && hasPanel('world:creator', 'status')
        ? invokePanel<CreatorStatusSnapshot | null>('world:creator', 'status', 'state', [], opts)
        : Promise.resolve(null),
      mounts.wechat && hasPanel('world:wechat', 'status')
        ? invokePanel<WeChatStatusSnapshot | null>('world:wechat', 'status', 'state', [], opts)
        : Promise.resolve(null),
      mounts.proactive && hasPanel('world:proactive', 'status')
        ? invokePanel<ProactiveStatusSnapshot | null>('world:proactive', 'status', 'state', [], opts)
        : Promise.resolve(null),
      mounts.notice && hasPanel('world:coopanion', 'alarms')
        ? invokePanel<AlarmsStatusSnapshot | null>('world:coopanion', 'alarms', 'list', [], opts)
        : Promise.resolve(null),
      affectMounted
        ? invokePanel<AffectStatusSnapshot | null>('world:affect', 'status', 'state', [], opts)
        : Promise.resolve(null),
    ]);
    if (signal.aborted) return;

    // 1. Capabilities, Business Track Switches & Browser Action Permissions
    capList.replaceChildren();
    trackList.replaceChildren();
    browserPermList.replaceChildren();
    const groups = cfgRes.status === 'fulfilled' ? (cfgRes.value?.groups ?? []) : [];
    const capGroup = groups.find((g) => g.group.id === 'capabilities');
    const capValues = capGroup?.values ?? {};
    for (const item of CAP_KEYS) {
      const row = ui.rowbar();
      const checked = item.defaultValue === true ? capValues[item.key] !== false : capValues[item.key] === true;
      const pill = ui.pill(checked ? (isEn ? 'ON' : '开启') : (isEn ? 'DORMANT' : '休眠'), checked ? 'on' : 'off');
      const toggleBtn = ui.button(checked ? (isEn ? 'Disable' : '休眠') : (isEn ? 'Enable' : '开启'), {
        size: 'sm',
        onClick: async () => {
          try {
            await post('/api/config', { group: 'capabilities', values: { [item.key]: !checked } }, opts);
            capMsg.textContent = `${item.label}: ${T.saved}`;
            capMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            capMsg.textContent = err instanceof Error ? err.message : String(err);
            capMsg.classList.add('bad');
          }
        },
      });
      row.append(ui.h('span', null, item.label), ui.h('span', 'grow'), pill, toggleBtn);
      capList.append(row);
    }

    // 1b. Mac Local Control & Authorized Folders
    macBody.replaceChildren();
    const macGroup = groups.find((g) => g.group.id === 'world:mac-control' || g.group.id === 'mac-control');
    const cuaGroup = groups.find((g) => g.group.id === 'world:desktop-pet:cua');
    const macVals = macGroup?.values ?? {};
    const macEnabled = capValues['features.macControl'] !== false;
    const authDirs = parseStringList(macVals['worlds.mac-control.authorizedDirs'], MAC_QUICK_DIRS);
    const saveMacDirs = async (nextDirs: string[]) => {
      try {
        const uniq = [...new Set(nextDirs.map((s) => s.trim()).filter(Boolean))];
        await post('/api/config', {
          group: macGroup?.group.id ?? 'world:mac-control',
          values: { 'worlds.mac-control.authorizedDirs': uniq.join(', ') },
        }, opts);
        macMsg.textContent = `${isEn ? 'Authorized folders' : '已授权目录'}: ${T.saved}`;
        macMsg.classList.remove('bad');
        await loadAll();
      } catch (err) {
        macMsg.textContent = err instanceof Error ? err.message : String(err);
        macMsg.classList.add('bad');
      }
    };

    const macStatusRow = ui.rowbar();
    macStatusRow.append(
      ui.h('span', null, isEn ? 'Mac Local Control (L1–L3 · ~/.ssh & Keychains permanently blocked)' : '本机控制总状态（~/.ssh 与钥匙串永久拦截，永不永久删除）'),
      ui.h('span', 'grow'),
      ui.pill(macEnabled ? (isEn ? 'ON' : '开启') : (isEn ? 'OFF' : '关闭'), macEnabled ? 'on' : 'off'),
    );
    macBody.append(macStatusRow);

    macBody.append(ui.h('p', 'home-note', isEn ? 'Authorized Folders (L1 read/open · L2 organize)' : '已授权本地目录（允许打开、查看与整理）'));
    if (authDirs.length === 0) {
      macBody.append(ui.h('p', 'home-note', isEn ? 'Workspace only (no extra folders authorized).' : '当前仅限工作区目录（未添加额外授权目录）。'));
    } else {
      for (const dir of authDirs) {
        const dirRow = ui.rowbar();
        const rmBtn = ui.button(isEn ? 'Remove' : '移除', {
          size: 'sm',
          onClick: () => void saveMacDirs(authDirs.filter((d) => d !== dir)),
        });
        dirRow.append(ui.h('span', null, dir), ui.h('span', 'grow'), rmBtn);
        macBody.append(dirRow);
      }
    }

    const quickRow = ui.rowbar();
    for (const qd of MAC_QUICK_DIRS) {
      const already = authDirs.includes(qd);
      const qBtn = ui.button(isEn ? `+ ${qd}` : `添加 ${qd}`, {
        size: 'sm',
        onClick: () => { if (!already) void saveMacDirs([...authDirs, qd]); },
      });
      if (already) qBtn.disabled = true;
      quickRow.append(qBtn);
    }
    macBody.append(quickRow);

    const addDirRow = ui.rowbar();
    const pickDirBtn = ui.button(isEn ? 'Choose Folder…' : '选择文件夹', {
      size: 'sm',
      onClick: async () => {
        pickDirBtn.disabled = true;
        try {
          const selected = await pickPath({
            kind: 'directory',
            title: isEn ? 'Choose folder to authorize for Xi' : '选择要授权的本地文件夹',
          }, opts);
          if (selected) {
            await saveMacDirs([...authDirs, selected]);
          }
        } catch (err) {
          macMsg.textContent = err instanceof Error ? err.message : String(err);
          macMsg.classList.add('bad');
        } finally {
          pickDirBtn.disabled = false;
        }
      },
    });
    const addDirInput = ui.input({
      type: 'text',
      value: '',
      placeholder: isEn ? 'Or enter path, e.g. ~/Projects' : '或输入本地目录路径，如 ~/Projects',
      cls: 'grow',
    });
    const addDirBtn = ui.button(isEn ? 'Add' : '添加', {
      size: 'sm',
      onClick: () => {
        const val = addDirInput.value.trim();
        if (!val) return;
        void saveMacDirs([...authDirs, val]);
      },
    });
    addDirRow.append(pickDirBtn, addDirInput, addDirBtn);
    macBody.append(addDirRow);

    const macToggleDefs: ReadonlyArray<{ key: string; label: string; fallback: boolean }> = [
      { key: 'worlds.mac-control.confirmTrash', label: isEn ? 'Confirm Before Moving to Trash' : '移入废纸篓前气泡确认', fallback: true },
      { key: 'worlds.mac-control.confirmL3Commands', label: isEn ? 'Confirm Before Local Commands (L3)' : '执行本机命令前气泡确认（L3）', fallback: true },
      { key: 'worlds.mac-control.autoAllowL2Organize', label: isEn ? 'Allow Folder Organization (L2)' : '允许授权目录内整理文件（L2）', fallback: true },
      { key: 'worlds.mac-control.allowL3Commands', label: isEn ? 'Allow Controlled Local Commands (L3)' : '允许受控 Shell / AppleScript（L3）', fallback: true },
    ];
    for (const tdef of macToggleDefs) {
      const tRow = ui.rowbar();
      const raw = macVals[tdef.key];
      const on = typeof raw === 'boolean' ? raw : tdef.fallback;
      const pill = ui.pill(on ? (isEn ? 'ON' : '开启') : (isEn ? 'OFF' : '关闭'), on ? 'on' : 'off');
      const tBtn = ui.button(on ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
        size: 'sm',
        onClick: async () => {
          try {
            await post('/api/config', {
              group: macGroup?.group.id ?? 'world:mac-control',
              values: { [tdef.key]: !on },
            }, opts);
            macMsg.textContent = `${tdef.label}: ${T.saved}`;
            macMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            macMsg.textContent = err instanceof Error ? err.message : String(err);
            macMsg.classList.add('bad');
          }
        },
      });
      tRow.append(ui.h('span', null, tdef.label), ui.h('span', 'grow'), pill, tBtn);
      macBody.append(tRow);
    }

    if (cuaGroup) {
      const cuaVals = cuaGroup.values ?? {};
      const cuaControlOn = cuaVals['worlds.desktop-pet.cua.control'] === true;
      const cuaBundles = parseStringList(cuaVals['worlds.desktop-pet.cua.authorizedBundles'], []);
      const focusOn = cuaVals['worlds.desktop-pet.cua.allowForegroundFocus'] === true;

      const controlRow = ui.rowbar();
      const controlPill = ui.pill(cuaControlOn ? (isEn ? 'ON' : '开启') : (isEn ? 'OFF' : '关闭'), cuaControlOn ? 'on' : 'off');
      const controlBtn = ui.button(cuaControlOn ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
        size: 'sm',
        onClick: async () => {
          try {
            await post('/api/config', {
              group: cuaGroup.group.id,
              values: { 'worlds.desktop-pet.cua.control': !cuaControlOn },
            }, opts);
            macMsg.textContent = `${isEn ? 'CUA Input Control' : 'CUA 键鼠输入控制'}: ${T.saved}`;
            macMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            macMsg.textContent = err instanceof Error ? err.message : String(err);
            macMsg.classList.add('bad');
          }
        },
      });
      controlRow.append(
        ui.h('span', null, isEn
          ? 'Allow CUA Keyboard/Mouse Input (OFF = observe screen only)'
          : '允许 CUA 键鼠输入（关闭时仅观察屏幕，开启后允许受控输入）'),
        ui.h('span', 'grow'),
        controlPill,
        controlBtn,
      );
      macBody.append(controlRow);

      macBody.append(ui.h('p', 'home-note', isEn
        ? 'CUA Authorized App Bundles (browsers & Keychain permanently blocked)'
        : 'CUA 授权应用 Bundle ID（浏览器与钥匙串永久拦截）'));
      const bundleRow = ui.rowbar();
      const bundleInput = ui.input({
        type: 'text',
        value: cuaBundles.join(', '),
        placeholder: isEn ? 'e.g. com.lemon.lvpro, com.apple.Notes' : '如 com.lemon.lvpro, com.apple.Notes（逗号分隔）',
        cls: 'grow',
      });
      const bundleSaveBtn = ui.button(isEn ? 'Save' : '修改', {
        size: 'sm',
        onClick: async () => {
          try {
            const nextList = parseStringList(bundleInput.value, []);
            await post('/api/config', {
              group: cuaGroup.group.id,
              values: { 'worlds.desktop-pet.cua.authorizedBundles': nextList },
            }, opts);
            macMsg.textContent = `${isEn ? 'CUA Authorized Bundles' : 'CUA 授权应用'}: ${T.saved}`;
            macMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            macMsg.textContent = err instanceof Error ? err.message : String(err);
            macMsg.classList.add('bad');
          }
        },
      });
      bundleRow.append(bundleInput, bundleSaveBtn);
      macBody.append(bundleRow);

      const focusRow = ui.rowbar();
      const focusPill = ui.pill(focusOn ? (isEn ? 'ON' : '开启') : (isEn ? 'OFF' : '关闭'), focusOn ? 'on' : 'off');
      const focusBtn = ui.button(focusOn ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
        size: 'sm',
        onClick: async () => {
          try {
            await post('/api/config', {
              group: cuaGroup.group.id,
              values: { 'worlds.desktop-pet.cua.allowForegroundFocus': !focusOn },
            }, opts);
            macMsg.textContent = `${isEn ? 'CUA Foreground Focus' : 'CUA 允许前台切窗'}: ${T.saved}`;
            macMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            macMsg.textContent = err instanceof Error ? err.message : String(err);
            macMsg.classList.add('bad');
          }
        },
      });
      focusRow.append(ui.h('span', null, isEn ? 'Allow CUA Foreground Focus' : '允许 CUA 前台切窗（需确认）'), ui.h('span', 'grow'), focusPill, focusBtn);
      macBody.append(focusRow);
    }

    const creatorGroup = groups.find((g) => g.group.id === 'world:creator' || g.group.id === 'creator');
    const wechatGroup = groups.find((g) => g.group.id === 'world:wechat' || g.group.id === 'wechat');
    const companionGroup = groups.find((g) => g.group.id === 'companion');

    trackList.append(ui.h('p', 'home-note', isEn ? 'Business Track Switches (hot-reloaded)' : '业务轨道开关（热生效）'));
    for (const item of TRACK_KEYS) {
      const mounted = item.groupId === 'world:creator' ? mounts.creator : mounts.wechat;
      const groupObj = item.groupId === 'world:creator' ? creatorGroup : wechatGroup;
      const row = ui.rowbar();
      if (!mounted || !groupObj) {
        row.append(
          ui.h('span', null, item.label),
          ui.h('span', 'grow'),
          ui.pill(isEn ? 'Unmounted' : '未挂载', 'off'),
        );
        trackList.append(row);
        continue;
      }
      const rawVal = groupObj.values[item.key];
      const checked = typeof rawVal === 'boolean' ? rawVal : item.defaultValue;
      const pill = ui.pill(checked ? (isEn ? 'ON' : '开启') : (isEn ? 'OFF' : '关闭'), checked ? 'on' : 'off');
      const toggleBtn = ui.button(checked ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
        size: 'sm',
        onClick: async () => {
          try {
            await post('/api/config', { group: groupObj.group.id, values: { [item.key]: !checked } }, opts);
            capMsg.textContent = `${item.label}: ${T.saved}`;
            capMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            capMsg.textContent = err instanceof Error ? err.message : String(err);
            capMsg.classList.add('bad');
          }
        },
      });
      row.append(ui.h('span', null, item.label), ui.h('span', 'grow'), pill, toggleBtn);
      trackList.append(row);
    }

    if (mounts.creator && creatorGroup) {
      const cVals = creatorGroup.values ?? {};
      trackList.append(ui.h('p', 'home-note', isEn
        ? 'Douyin Observation Diary Focus & Pillar Weights (hot-reloaded)'
        : '抖音《人类观察日记》定向选题与子栏配比（热生效）'));

      const rawFocus = cVals['worlds.creator.douyinTopicFocus'];
      const focusStr = Array.isArray(rawFocus)
        ? rawFocus.map((x) => String(x ?? '').trim()).filter(Boolean).join(', ')
        : (typeof rawFocus === 'string' ? rawFocus.trim() : '');
      const focusRow = ui.rowbar();
      const focusInput = ui.input({
        type: 'text',
        value: focusStr,
        placeholder: isEn
          ? 'Comma-separated keywords (blank = auto 4-pillar discovery)'
          : '填写定向关键词，逗号分隔（留空按 4 子栏自主选题）',
        cls: 'grow',
      });
      const focusSaveBtn = ui.button(isEn ? 'Save' : '修改', {
        size: 'sm',
        onClick: async () => {
          try {
            await post('/api/config', {
              group: creatorGroup.group.id,
              values: { 'worlds.creator.douyinTopicFocus': focusInput.value.trim() },
            }, opts);
            capMsg.textContent = `${isEn ? 'Douyin Topic Focus' : '抖音定向选题池'}: ${T.saved}`;
            capMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            capMsg.textContent = err instanceof Error ? err.message : String(err);
            capMsg.classList.add('bad');
          }
        },
      });
      focusRow.append(ui.h('span', null, isEn ? 'Topic Focus' : '定向选题池'), focusInput, focusSaveBtn);
      trackList.append(focusRow);

      const pillarDefs: ReadonlyArray<{ key: string; label: string; fallback: number }> = [
        { key: 'worlds.creator.douyinObservationPillars.human_quirks', label: isEn ? 'Quirks' : '迷惑行为', fallback: 40 },
        { key: 'worlds.creator.douyinObservationPillars.ai_vs_human', label: isEn ? 'AI vs Human' : '人机反差', fallback: 30 },
        { key: 'worlds.creator.douyinObservationPillars.life_hack_story', label: isEn ? 'Life Hacks' : '避坑小招', fallback: 20 },
        { key: 'worlds.creator.douyinObservationPillars.cyber_thought', label: isEn ? 'Cyber Thought' : '温柔脑洞', fallback: 10 },
      ];
      const pillarRow = ui.rowbar();
      const pillarInputs: Array<{ key: string; input: HTMLInputElement; fallback: number }> = [];
      for (const p of pillarDefs) {
        const rawNum = Number(cVals[p.key]);
        const curVal = Number.isFinite(rawNum) && rawNum >= 0 ? Math.min(100, Math.round(rawNum)) : p.fallback;
        const inp = ui.input({ type: 'number', value: String(curVal) });
        inp.min = '0';
        inp.max = '100';
        inp.style.width = '56px';
        inp.setAttribute('aria-label', p.label);
        pillarInputs.push({ key: p.key, input: inp, fallback: p.fallback });
        pillarRow.append(ui.h('span', 'home-note', p.label), inp);
      }
      const pillarSaveBtn = ui.button(isEn ? 'Save' : '修改', {
        size: 'sm',
        onClick: async () => {
          try {
            const values: Record<string, number> = {};
            for (const item of pillarInputs) {
              const n = Number(item.input.value);
              values[item.key] = Number.isFinite(n) && n >= 0 ? Math.min(100, Math.round(n)) : item.fallback;
            }
            await post('/api/config', { group: creatorGroup.group.id, values }, opts);
            capMsg.textContent = `${isEn ? 'Douyin Pillar Weights' : '抖音子栏配比'}: ${T.saved}`;
            capMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            capMsg.textContent = err instanceof Error ? err.message : String(err);
            capMsg.classList.add('bad');
          }
        },
      });
      pillarRow.append(ui.h('span', 'grow'), pillarSaveBtn);
      trackList.append(pillarRow);
    }

    browserPermList.append(ui.h('p', 'home-note', isEn ? 'Browser Action Permissions (hot-reloaded)' : '浏览器动作权限（热生效）'));
    const companionVals = companionGroup?.values ?? {};
    for (const item of BROWSER_PERM_KEYS) {
      const row = ui.rowbar();
      if (!companionGroup) {
        row.append(
          ui.h('span', null, item.label),
          ui.h('span', 'grow'),
          ui.pill(isEn ? 'Unavailable' : '不可用', 'off'),
        );
        browserPermList.append(row);
        continue;
      }
      const rawVal = companionVals[item.key];
      const checked = typeof rawVal === 'boolean' ? rawVal : item.defaultValue;
      const pill = ui.pill(checked ? (isEn ? 'ON' : '开启') : (isEn ? 'OFF' : '关闭'), checked ? 'on' : 'off');
      const toggleBtn = ui.button(checked ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
        size: 'sm',
        onClick: async () => {
          try {
            await post('/api/config', { group: 'companion', values: { [item.key]: !checked } }, opts);
            capMsg.textContent = `${item.label}: ${T.saved}`;
            capMsg.classList.remove('bad');
            await loadAll();
          } catch (err) {
            capMsg.textContent = err instanceof Error ? err.message : String(err);
            capMsg.classList.add('bad');
          }
        },
      });
      row.append(ui.h('span', null, item.label), ui.h('span', 'grow'), pill, toggleBtn);
      browserPermList.append(row);
    }

    if (companionGroup) {
      browserPermList.append(ui.h('p', 'home-note', isEn
        ? 'Heartbeat Autonomous Web Exploration & Multi-Platform Social (hot-reloaded)'
        : '心跳自主探索与多平台社交（热生效）'));

      const saveCompanion = async (values: Record<string, unknown>, label: string) => {
        try {
          await post('/api/config', { group: 'companion', values }, opts);
          capMsg.textContent = `${label}: ${T.saved}`;
          capMsg.classList.remove('bad');
          await loadAll();
        } catch (err) {
          capMsg.textContent = err instanceof Error ? err.message : String(err);
          capMsg.classList.add('bad');
        }
      };

      const aeEnabled = companionVals['companion.autonomousExplore.enabled'] === true;
      const aeRow = ui.rowbar();
      aeRow.append(
        ui.h('span', null, isEn
          ? 'Autonomous Web Exploration (idle-driven all day; dormant by default)'
          : '自主互联网探索总开关（全天空闲触发，默认休眠）'),
        ui.h('span', 'grow'),
        ui.pill(aeEnabled ? (isEn ? 'ON' : '开启') : (isEn ? 'DORMANT' : '休眠'), aeEnabled ? 'on' : 'off'),
        ui.button(aeEnabled ? (isEn ? 'Disable' : '休眠') : (isEn ? 'Enable' : '开启'), {
          size: 'sm',
          onClick: () => void saveCompanion(
            { 'companion.autonomousExplore.enabled': !aeEnabled },
            isEn ? 'Autonomous Exploration' : '自主互联网探索',
          ),
        }),
      );
      browserPermList.append(aeRow);

      const aeToggles: ReadonlyArray<{ key: string; label: string; fallback: boolean }> = [
        {
          key: 'companion.autonomousExplore.allowSocialInteract',
          label: isEn ? 'Allow Lightweight Public Social Interactions' : '允许自主轻互动（点赞/收藏/评论）',
          fallback: DEFAULT_AUTONOMOUS_EXPLORE.allowSocialInteract,
        },
        {
          key: 'companion.autonomousExplore.openWebEnabled',
          label: isEn ? 'Open-Web Free Exploration (Unrestricted Sites, Likes/Comments)' : '开放互联网自由探索（不限网站，可点赞评论）',
          fallback: DEFAULT_AUTONOMOUS_EXPLORE.openWebEnabled,
        },
        {
          key: 'companion.autonomousExplore.muteAudio',
          label: isEn ? 'Force Mute Browser Audio During Exploration' : '自主探索强制静音播放',
          fallback: DEFAULT_AUTONOMOUS_EXPLORE.muteAudio,
        },
      ];
      for (const t of aeToggles) {
        const cur = typeof companionVals[t.key] === 'boolean' ? Boolean(companionVals[t.key]) : t.fallback;
        const tRow = ui.rowbar();
        tRow.append(
          ui.h('span', null, t.label),
          ui.h('span', 'grow'),
          ui.pill(cur ? (isEn ? 'ON' : '开启') : (isEn ? 'OFF' : '关闭'), cur ? 'on' : 'off'),
          ui.button(cur ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
            size: 'sm',
            onClick: () => void saveCompanion({ [t.key]: !cur }, t.label),
          }),
        );
        browserPermList.append(tRow);
      }

      const activePlatforms = parseStringList(
        companionVals['companion.autonomousExplore.platforms'],
        AUTONOMOUS_EXPLORE_PLATFORMS,
      );
      const platRow = ui.rowbar();
      platRow.append(ui.h('span', 'home-note', isEn ? 'Explore Platforms' : '探索平台'));
      for (const pid of AUTONOMOUS_EXPLORE_PLATFORMS) {
        const meta = AUTONOMOUS_EXPLORE_PLATFORM_META[pid];
        const on = activePlatforms.includes(pid);
        const pLabel = isEn ? meta.labelEn : meta.labelZh;
        platRow.append(ui.button(`${on ? '✓ ' : ''}${pLabel}`, {
          size: 'sm',
          variant: on ? 'primary' : undefined,
          onClick: () => {
            const next = on
              ? activePlatforms.filter((x) => x !== pid)
              : [...activePlatforms, pid];
            void saveCompanion(
              { 'companion.autonomousExplore.platforms': next.join(', ') },
              isEn ? 'Explore Platforms' : '探索平台',
            );
          },
        }));
      }
      browserPermList.append(platRow);

      const activeSites = parseStringList(
        companionVals['permissions.browser.autonomousInteractSites'],
        [AUTONOMOUS_EXPLORE_PLATFORM_META.douyin.siteDomain],
      );
      const siteRow = ui.rowbar();
      siteRow.append(ui.h('span', 'home-note', isEn ? 'Popup-Free Interact Sites' : '免弹窗互动站点'));
      for (const pid of AUTONOMOUS_EXPLORE_PLATFORMS) {
        const meta = AUTONOMOUS_EXPLORE_PLATFORM_META[pid];
        const on = activeSites.includes(meta.siteDomain);
        const sLabel = isEn ? meta.labelEn : meta.labelZh;
        siteRow.append(ui.button(`${on ? '✓ ' : ''}${sLabel}`, {
          size: 'sm',
          variant: on ? 'primary' : undefined,
          onClick: () => {
            const next = on
              ? activeSites.filter((x) => x !== meta.siteDomain)
              : [...activeSites, meta.siteDomain];
            void saveCompanion(
              { 'permissions.browser.autonomousInteractSites': next.join(', ') },
              isEn ? 'Popup-Free Interact Sites' : '免弹窗互动站点',
            );
          },
        }));
      }
      browserPermList.append(siteRow);

      const budgetDefs: ReadonlyArray<{ key: string; label: string; fallback: number; min: number; max: number }> = [
        { key: 'companion.autonomousExplore.idleActivateMinutes', label: isEn ? 'Idle(m)' : '空闲(分)', fallback: DEFAULT_AUTONOMOUS_EXPLORE.idleActivateMinutes, min: 5, max: 180 },
        { key: 'companion.autonomousExplore.cooldownMinutes', label: isEn ? 'Interval(m)' : '间隔(分)', fallback: DEFAULT_AUTONOMOUS_EXPLORE.cooldownMinutes, min: 15, max: 720 },
        { key: 'companion.autonomousExplore.maxSessionsPerDay', label: isEn ? 'Max/Day' : '每日上限', fallback: DEFAULT_AUTONOMOUS_EXPLORE.maxSessionsPerDay, min: 1, max: 24 },
        { key: 'companion.autonomousExplore.openWebMaxSessionsPerDay', label: isEn ? 'OpenWeb/Day' : '开放/日', fallback: DEFAULT_AUTONOMOUS_EXPLORE.openWebMaxSessionsPerDay, min: 0, max: MAX_OPEN_WEB_SESSIONS_PER_DAY },
        { key: 'companion.autonomousExplore.maxMinutesPerSession', label: isEn ? 'Session(m)' : '单次(分)', fallback: DEFAULT_AUTONOMOUS_EXPLORE.maxMinutesPerSession, min: 3, max: 60 },
        { key: 'companion.autonomousExplore.maxWritesPerSession', label: isEn ? 'Writes' : '写预算', fallback: DEFAULT_AUTONOMOUS_EXPLORE.maxWritesPerSession, min: 0, max: MAX_AUTONOMOUS_WRITES_PER_SESSION },
      ];
      const budgetRow = ui.rowbar();
      const budgetInputs: Array<{ key: string; input: HTMLInputElement; fallback: number; min: number; max: number }> = [];
      for (const b of budgetDefs) {
        const rawNum = Number(companionVals[b.key]);
        const curVal = Number.isFinite(rawNum) ? Math.max(b.min, Math.min(b.max, Math.round(rawNum))) : b.fallback;
        const inp = ui.input({ type: 'number', value: String(curVal) });
        inp.min = String(b.min);
        inp.max = String(b.max);
        inp.style.width = '68px';
        inp.setAttribute('aria-label', b.label);
        budgetInputs.push({ key: b.key, input: inp, fallback: b.fallback, min: b.min, max: b.max });
        budgetRow.append(ui.h('span', 'home-note', b.label), inp);
      }
      const budgetSaveBtn = ui.button(isEn ? 'Save' : '修改', {
        size: 'sm',
        onClick: () => {
          const values: Record<string, number> = {};
          for (const item of budgetInputs) {
            const n = Number(item.input.value);
            values[item.key] = Number.isFinite(n)
              ? Math.max(item.min, Math.min(item.max, Math.round(n)))
              : item.fallback;
          }
          void saveCompanion(values, isEn ? 'Exploration Budgets' : '自主探索配额');
        },
      });
      budgetRow.append(ui.h('span', 'grow'), budgetSaveBtn);
      browserPermList.append(budgetRow);

      const rawWindows = parseStringList(companionVals['companion.autonomousExplore.scheduledWindows'], []);
      const winRow = ui.rowbar();
      const winInput = ui.input({
        type: 'text',
        value: rawWindows.join(', '),
        placeholder: isEn
          ? 'Optional HH:MM-HH:MM windows (blank = idle-driven all day)'
          : '可选时段 HH:MM-HH:MM，逗号分隔（留空为全天空闲触发）',
        cls: 'grow',
      });
      const winSaveBtn = ui.button(isEn ? 'Save' : '修改', {
        size: 'sm',
        onClick: () => {
          const nextWindows = parseStringList(winInput.value, []);
          void saveCompanion(
            { 'companion.autonomousExplore.scheduledWindows': nextWindows.join(', ') },
            isEn ? 'Scheduled Windows' : '定时探索窗口',
          );
        },
      });
      winRow.append(ui.h('span', null, isEn ? 'Time Windows' : '探索时段'), winInput, winSaveBtn);
      browserPermList.append(winRow);

      const rawOpenWebWindows = parseStringList(companionVals['companion.autonomousExplore.openWebScheduledWindows'], []);
      const openWebWinRow = ui.rowbar();
      const openWebWinInput = ui.input({
        type: 'text',
        value: rawOpenWebWindows.join(', '),
        placeholder: isEn
          ? 'Optional open-web HH:MM-HH:MM windows (blank = idle-driven)'
          : '可选开放探索时段 HH:MM-HH:MM，逗号分隔（留空为全天空闲触发）',
        cls: 'grow',
      });
      const openWebWinSaveBtn = ui.button(isEn ? 'Save' : '修改', {
        size: 'sm',
        onClick: () => {
          const nextWindows = parseStringList(openWebWinInput.value, []);
          void saveCompanion(
            { 'companion.autonomousExplore.openWebScheduledWindows': nextWindows.join(', ') },
            isEn ? 'Open-Web Scheduled Windows' : '开放探索时段',
          );
        },
      });
      openWebWinRow.append(ui.h('span', null, isEn ? 'Open-Web Windows' : '开放时段'), openWebWinInput, openWebWinSaveBtn);
      browserPermList.append(openWebWinRow);
    }

    // 2. Growth
    growthBody.replaceChildren();
    const growth = growthRes.status === 'fulfilled' ? growthRes.value : null;
    if (!growth) {
      growthBody.append(ui.h('p', 'home-note', isEn ? 'Continuous growth engine is idle or unavailable.' : '自主成长引擎当前未启用或暂无待审批记录。'));
    } else {
      const proposals = growth.pendingRuleProposals ?? [];
      const summary = summarizeGrowthDashboard(growth);
      growthBody.append(ui.h('p', 'home-note',
        isEn
          ? `Pending proposals: ${summary.pendingProposals} · Recent nodes: ${summary.recentNodes} · Recipes: ${summary.aestheticRecipes} · Quarantined: ${summary.quarantinedMemes}`
          : `待审批提案：${summary.pendingProposals} · 最近兴趣节点：${summary.recentNodes} · 审美配方：${summary.aestheticRecipes} · 冷静池隔离：${summary.quarantinedMemes}`,
      ));

      // Last Night's Growth Digest card (bilingual) + Profile Rollback
      const digest = growth.lastDigest;
      const profVer = growth.selfEvolutionProfile?.version ?? 0;
      const activePbCount = Array.isArray(growth.skillPlaybooks) ? growth.skillPlaybooks.length : 0;
      const canary = growth.lastCanaryReport;
      const canaryText = canary
        ? (canary.passed
          ? (isEn ? `Canary PASS (${canary.passedCases ?? 0}/${canary.totalCases ?? 0})` : `金丝雀通过（${canary.passedCases ?? 0}/${canary.totalCases ?? 0}）`)
          : (isEn ? `Canary FAIL (${canary.failedCases ?? 0}/${canary.totalCases ?? 0})` : `金丝雀未过（${canary.failedCases ?? 0}/${canary.totalCases ?? 0}）`))
        : (isEn ? 'Canary: idle' : '金丝雀：待运行');
      const digestLine = digest
        ? (isEn
          ? `Last Night's Growth Digest (${digest.date ?? '—'}): Reflections +${digest.reflections?.reflectionsCreated ?? 0} · Lexicon +${digest.lexicon?.promoted ?? 0} · Playbooks ${digest.skillPlaybooks?.totalActive ?? activePbCount} · Profile v${profVer} · ${canaryText}`
          : `昨晚成长晨报（${digest.date ?? '—'}）：反思 +${digest.reflections?.reflectionsCreated ?? 0} · 语用词晋升 +${digest.lexicon?.promoted ?? 0} · 技能手册 ${digest.skillPlaybooks?.totalActive ?? activePbCount} 条 · 成长档案 v${profVer} · ${canaryText}`)
        : (isEn
          ? `Last Night's Growth Digest: pending 03:05 run · Playbooks ${activePbCount} · Profile v${profVer} · ${canaryText}`
          : `昨晚成长晨报：等待 03:05 夜间反刍 · 技能手册 ${activePbCount} 条 · 成长档案 v${profVer} · ${canaryText}`);
      const digestBar = ui.rowbar();
      digestBar.append(
        ui.h('span', 'home-note', digestLine),
        ui.h('span', 'grow'),
      );
      if (memoryPage && profVer > 0) {
        digestBar.append(ui.button(isEn ? 'Rollback Profile' : '回滚成长档案', {
          size: 'sm',
          onClick: async () => {
            await invokePanel(memoryPage.id, 'hindsight', 'continuous-growth-profile-rollback', [0], opts);
            await loadAll();
          },
        }));
      }
      growthBody.append(digestBar);

      // 6-item Growth Funnel Health traffic-light bar (48h zero => yellow)
      const funnelHealth = Array.isArray(growth.funnelHealth) ? growth.funnelHealth : [];
      if (funnelHealth.length > 0) {
        growthBody.append(ui.h('p', 'home-note solis-hub-subhead', isEn ? 'Growth Funnel Health (48h)' : '成长闭环健康度（近 48h，核心为 0 亮黄灯）'));
        const healthBar = ui.rowbar();
        healthBar.style.flexWrap = 'wrap';
        healthBar.style.gap = '6px';
        for (const m of funnelHealth) {
          const label = isEn ? m.labelEn : m.labelZh;
          const pill = ui.pill(`${label}: ${m.value48h}`, m.status === 'green' ? 'on' : 'off');
          if (m.status === 'yellow') {
            pill.style.background = 'rgba(245, 158, 11, 0.18)';
            pill.style.color = '#b45309';
          } else if (m.status === 'red') {
            pill.style.background = 'rgba(239, 68, 68, 0.18)';
            pill.style.color = '#b91c1c';
          }
          const tip = isEn ? m.detailEn : m.detailZh;
          if (tip) pill.title = tip;
          healthBar.append(pill);
        }
        growthBody.append(healthBar);
      }

      // Pending Episodic Rewrite Drafts
      const episodicDrafts = Array.isArray(growth.episodicDrafts) ? growth.episodicDrafts : [];
      if (episodicDrafts.length > 0) {
        growthBody.append(ui.h('p', 'home-note solis-hub-subhead', isEn ? 'Episodic Rewrite Drafts' : '待审批表达纠偏草案'));
        const draftList = ui.h('div', 'solis-hub-items');
        for (const d of episodicDrafts.slice(0, 8)) {
          const item = ui.h('div', 'solis-hub-item');
          const main = ui.h('div', 'solis-hub-item-main');
          const text = d.suggestedRewrite
            ? `[${d.kind}] ${d.badUtterance ?? d.sanitizedContext} → ${d.suggestedRewrite}`
            : `[${d.kind}] ${d.sanitizedContext}`;
          main.append(ui.h('span', 'solis-hub-item-text', text));
          const actions = ui.h('div', 'solis-hub-item-actions');
          actions.append(
            ui.button(T.approve, {
              size: 'sm',
              variant: 'primary',
              onClick: async () => {
                if (!memoryPage) return;
                await invokePanel(memoryPage.id, 'hindsight', 'continuous-growth-episodic-review', [d.id, 'approved'], opts);
                await loadAll();
              },
            }),
            ui.button(T.reject, {
              size: 'sm',
              onClick: async () => {
                if (!memoryPage) return;
                await invokePanel(memoryPage.id, 'hindsight', 'continuous-growth-episodic-review', [d.id, 'rejected'], opts);
                await loadAll();
              },
            }),
          );
          item.append(main, actions);
          draftList.append(item);
        }
        growthBody.append(draftList);
      }
      if (proposals.length > 0) {
        const bulkBar = ui.rowbar();
        bulkBar.append(
          ui.h('span', 'home-note', isEn
            ? `Showing ${Math.min(10, proposals.length)} of ${proposals.length} pending rule proposals`
            : `当前展示前 ${Math.min(10, proposals.length)} 条（共 ${proposals.length} 条待审批提案）`),
          ui.h('span', 'grow'),
          ui.button(isEn ? 'Reject All' : '全部拒绝', {
            size: 'sm',
            onClick: async () => {
              if (!memoryPage) return;
              await invokePanel(memoryPage.id, 'hindsight', 'continuous-growth-proposal-review', ['*', 'reject_all'], opts);
              await loadAll();
            },
          }),
        );
        growthBody.append(bulkBar);

        const proposalList = ui.h('div', 'solis-hub-items');
        for (const p of proposals.slice(0, 10)) {
          const item = ui.h('div', 'solis-hub-item');
          const main = ui.h('div', 'solis-hub-item-main');
          main.append(ui.h('span', 'solis-hub-item-text', formatProposalLabel(p)));
          const actions = ui.h('div', 'solis-hub-item-actions');
          actions.append(
            ui.button(T.approve, {
              size: 'sm',
              variant: 'primary',
              onClick: async () => {
                if (!memoryPage) return;
                await invokePanel(memoryPage.id, 'hindsight', 'continuous-growth-proposal-review', [p.id, 'approved'], opts);
                await loadAll();
              },
            }),
            ui.button(T.reject, {
              size: 'sm',
              onClick: async () => {
                if (!memoryPage) return;
                await invokePanel(memoryPage.id, 'hindsight', 'continuous-growth-proposal-review', [p.id, 'rejected'], opts);
                await loadAll();
              },
            }),
          );
          item.append(main, actions);
          proposalList.append(item);
        }
        growthBody.append(proposalList);
      }

      const customKeywords = Array.isArray(growth.customFilterKeywords) ? growth.customFilterKeywords : [];
      if (customKeywords.length > 0) {
        growthBody.append(ui.h('p', 'home-note solis-hub-subhead', isEn ? 'Active Custom Filter Keywords' : '已生效自定义过滤词'));
        const kwList = ui.h('div', 'solis-hub-items');
        for (const kw of customKeywords) {
          const item = ui.h('div', 'solis-hub-item');
          const main = ui.h('div', 'solis-hub-item-main');
          main.append(ui.h('span', 'solis-hub-item-text', kw));
          const actions = ui.h('div', 'solis-hub-item-actions');
          actions.append(
            ui.button(isEn ? 'Remove' : '移除', {
              size: 'sm',
              onClick: async () => {
                if (!memoryPage) return;
                await invokePanel(memoryPage.id, 'hindsight', 'continuous-growth-proposal-review', [kw, 'remove_keyword'], opts);
                await loadAll();
              },
            }),
          );
          item.append(main, actions);
          kwList.append(item);
        }
        growthBody.append(kwList);
      }

      const nodes = Array.isArray(growth.diary) ? growth.diary.slice(0, 5) : [];
      if (nodes.length > 0) {
        growthBody.append(ui.h('p', 'home-note solis-hub-subhead', isEn ? 'Recent Interest Nodes' : '最近兴趣节点'));
        const nodeList = ui.h('div', 'solis-hub-items');
        for (const node of nodes) {
          const item = ui.h('div', 'solis-hub-item');
          const main = ui.h('div', 'solis-hub-item-main solis-hub-node-main');
          const label = node.topic?.trim() || node.id;
          main.append(ui.h('span', 'solis-hub-item-text', label));
          if (node.status) {
            main.append(ui.pill(String(node.status), 'off'));
          }
          if (node.quarantined) {
            main.append(ui.pill(isEn ? 'Quarantined' : '冷静池', 'off'));
          }
          item.append(main);
          if (isSafeHttpUrl(node.source_url)) {
            const actions = ui.h('div', 'solis-hub-item-actions');
            const link = ui.h('a', 'home-link', isEn ? 'Source' : '来源') as HTMLAnchorElement;
            link.href = node.source_url!.trim();
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            actions.append(link);
            item.append(actions);
          }
          nodeList.append(item);
        }
        growthBody.append(nodeList);
      }
    }

    // 3. Browser, Creator & WeChat Live Status
    creatorBody.replaceChildren();
    const browserState = browserRes.status === 'fulfilled' ? browserRes.value : null;
    const creatorState = creatorRes.status === 'fulfilled' ? creatorRes.value : null;
    const wechatState = wechatRes.status === 'fulfilled' ? wechatRes.value : null;
    const summary3 = formatCreatorAndBrowserSummary({
      mounts,
      browser: browserState,
      creator: creatorState,
      wechat: wechatState,
      chatgptImageEnabled: capValues['features.chatgptImage'] === true,
      googleFlowEnabled: capValues['features.googleFlow'] === true,
      douyinCliEnabled: capValues['features.douyinCli'] === true,
      xhsCliEnabled: capValues['features.xhsCli'] === true,
      en: isEn,
    });

    const browserRow = ui.rowbar();
    browserRow.append(
      ui.h('span', null, summary3.browserLine),
      ui.h('span', 'grow'),
      ui.pill(mounts.browser ? (isEn ? 'Mounted' : '已挂载') : (isEn ? 'Unmounted' : '未挂载'), mounts.browser ? 'on' : 'off'),
    );
    creatorBody.append(browserRow);

    const creatorRow = ui.rowbar();
    creatorRow.append(
      ui.h('span', null, summary3.creatorLine),
      ui.h('span', 'grow'),
      ui.pill(mounts.creator ? (isEn ? 'Mounted' : '已挂载') : (isEn ? 'Unmounted' : '未挂载'), mounts.creator ? 'on' : 'off'),
    );
    creatorBody.append(creatorRow);

    for (const task of summary3.activeTasks) {
      const taskRow = ui.rowbar();
      const text = [task.taskId, task.track, task.status, task.topic].filter(Boolean).join(' · ');
      taskRow.append(ui.h('span', 'home-note', `• ${text}`));
      creatorBody.append(taskRow);
    }

    const wechatRow = ui.rowbar();
    wechatRow.append(
      ui.h('span', null, summary3.wechatLine),
      ui.h('span', 'grow'),
      ui.pill(mounts.wechat ? (isEn ? 'Mounted' : '已挂载') : (isEn ? 'Unmounted' : '未挂载'), mounts.wechat ? 'on' : 'off'),
    );
    creatorBody.append(wechatRow);

    if (!mounts.browser || !mounts.creator || !mounts.wechat) {
      creatorBody.append(ui.h('p', 'home-note', T.unmountedHint));
    }

    // 4. Voice & Persona
    voiceBody.replaceChildren();
    const voice = voiceRes.status === 'fulfilled' ? voiceRes.value : null;
    const voiceSummary = formatVoiceStatusSummary(mounts.voice ? voice : null, isEn);
    const voiceRow = ui.rowbar();
    voiceRow.append(
      ui.h('span', null, voiceSummary.summary),
      ui.h('span', 'grow'),
      ui.pill(voiceSummary.healthLabel, voiceSummary.healthTone),
    );
    voiceBody.append(voiceRow);
    if (!mounts.voice) {
      voiceBody.append(ui.h('p', 'home-note', T.unmountedHint));
    } else if (voiceSummary.errorDetail) {
      voiceBody.append(ui.h('p', 'home-note', isEn ? `Health error: ${voiceSummary.errorDetail}` : `健康检查异常：${voiceSummary.errorDetail}`));
    }

    // 5. Affect & Inner State
    affectBody.replaceChildren();
    const affectState = affectRes.status === 'fulfilled' ? affectRes.value : null;
    if (!affectMounted || !affectState) {
      const row = ui.rowbar();
      row.append(
        ui.h('span', null, isEn ? 'Native Affect Engine: Unmounted' : '原生情感引擎：未挂载'),
        ui.h('span', 'grow'),
        ui.pill(isEn ? 'Unmounted' : '未挂载', 'off'),
      );
      affectBody.append(row, ui.h('p', 'home-note', T.unmountedHint));
    } else {
      const topRow = ui.rowbar();
      const sensLabel = affectState.sensitivity === 'high'
        ? (isEn ? 'High sensitivity' : '高敏') : affectState.sensitivity === 'low'
          ? (isEn ? 'Low sensitivity' : '低敏') : (isEn ? 'Normal sensitivity' : '标准');
      topRow.append(
        ui.h('span', null, `${affectState.baselineSummary || (isEn ? 'Calm' : '心境平稳')} · ${sensLabel}`),
        ui.h('span', 'grow'),
        ui.pill(affectState.enabled !== false ? (isEn ? 'Active' : '运行中') : (isEn ? 'Off' : '已关闭'), affectState.enabled !== false ? 'on' : 'off'),
      );
      affectBody.append(topRow);
      const emotions = Array.isArray(affectState.emotions) ? affectState.emotions : [];
      if (emotions.length > 0) {
        const emoText = emotions.slice(0, 3).map((e) => `${e.label || e.kind}${e.remainingMinutes ? ` (${Math.round(e.remainingMinutes)}m)` : ''}`).join(' · ');
        affectBody.append(ui.h('p', 'home-note', isEn ? `Lingering emotions: ${emoText}` : `当下情绪余波：${emoText}`));
      } else {
        affectBody.append(ui.h('p', 'home-note', isEn ? 'Lingering emotions: none' : '当下情绪余波：暂无'));
      }
      const unresolved = Array.isArray(affectState.unresolved) ? affectState.unresolved : [];
      if (unresolved.length > 0) {
        affectBody.append(ui.h('p', 'home-note', isEn ? `Unresolved knots (${unresolved.length}):` : `未解长期心结（${unresolved.length} 条）：`));
        for (const u of unresolved.slice(0, 3)) {
          affectBody.append(ui.h('p', 'home-note', `• ${u.label || u.kind}${u.reason ? ` — ${u.reason}` : ''}`));
        }
      } else {
        affectBody.append(ui.h('p', 'home-note', isEn ? 'Unresolved knots: none' : '未解长期心结：暂无'));
      }
      const sharpRow = ui.rowbar();
      const sharpOn = affectState.sharpTongueWhenUpset !== false;
      const sharpToggle = ui.button(sharpOn ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
        size: 'sm',
        onClick: async () => {
          affectMsg.textContent = isEn ? 'Saving...' : '保存中…';
          try {
            await post('/api/config', {
              group: 'world:affect',
              values: { 'worlds.affect.sharpTongueWhenUpset': !sharpOn },
            }, opts);
            affectMsg.textContent = T.saved;
            await loadAll();
          } catch (err) {
            affectMsg.textContent = err instanceof Error ? err.message : String(err);
          }
        },
      });
      sharpRow.append(
        ui.h('span', 'home-note', isEn
          ? `Private sharp-tongue when upset: ${sharpOn ? 'On' : 'Off'}${affectState.sharpTongueActive ? ' (active)' : ''}`
          : `私域不爽嘴硬/毒舌模式：${sharpOn ? '已开启' : '已关闭'}${affectState.sharpTongueActive ? '（触发中）' : ''}`),
        ui.h('span', 'grow'),
        sharpToggle,
      );
      affectBody.append(sharpRow);

      const sensRow = ui.rowbar();
      const currentSens = affectState.sensitivity ?? 'normal';
      const sensLevels: ReadonlyArray<{ value: 'low' | 'normal' | 'high'; label: string }> = [
        { value: 'low', label: isEn ? 'Low' : '低敏' },
        { value: 'normal', label: isEn ? 'Normal' : '标准' },
        { value: 'high', label: isEn ? 'High' : '高敏' },
      ];
      sensRow.append(
        ui.h('span', 'home-note', isEn ? 'Sensitivity' : '情绪敏感度'),
        ui.h('span', 'grow'),
      );
      for (const lvl of sensLevels) {
        sensRow.append(ui.button(lvl.label, {
          size: 'sm',
          variant: currentSens === lvl.value ? 'primary' : undefined,
          onClick: async () => {
            affectMsg.textContent = isEn ? 'Saving...' : '保存中…';
            try {
              await post('/api/config', {
                group: 'world:affect',
                values: { 'worlds.affect.sensitivity': lvl.value },
              }, opts);
              affectMsg.textContent = T.saved;
              await loadAll();
            } catch (err) {
              affectMsg.textContent = err instanceof Error ? err.message : String(err);
            }
          },
        }));
      }
      affectBody.append(sensRow);

      const touchRow = ui.rowbar();
      const touchLinkOn = affectState.linkTouchInput !== false;
      touchRow.append(
        ui.h('span', 'home-note', isEn
          ? `Real-time touch mood stream: ${touchLinkOn ? 'On (wakes on boundary)' : 'Off'}`
          : `实时触碰情绪联动：${touchLinkOn ? '已开启（越界即刻唤醒）' : '已关闭'}`),
        ui.h('span', 'grow'),
        ui.button(touchLinkOn ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
          size: 'sm',
          onClick: async () => {
            affectMsg.textContent = isEn ? 'Saving...' : '保存中…';
            try {
              await post('/api/config', {
                group: 'world:affect',
                values: { 'worlds.affect.linkTouchInput': !touchLinkOn },
              }, opts);
              affectMsg.textContent = T.saved;
              await loadAll();
            } catch (err) {
              affectMsg.textContent = err instanceof Error ? err.message : String(err);
            }
          },
        }),
      );
      affectBody.append(touchRow);

      const rtVoiceRow = ui.rowbar();
      const rtVoiceOn = affectState.realtimeTouchVoice !== false;
      rtVoiceRow.append(
        ui.h('span', 'home-note', isEn
          ? `Real-time emotional touch voice: ${rtVoiceOn ? 'On' : 'Off'}`
          : `实时情绪触摸语音：${rtVoiceOn ? '已开启' : '已关闭'}`),
        ui.h('span', 'grow'),
        ui.button(rtVoiceOn ? (isEn ? 'Disable' : '关闭') : (isEn ? 'Enable' : '开启'), {
          size: 'sm',
          onClick: async () => {
            affectMsg.textContent = isEn ? 'Saving...' : '保存中…';
            try {
              await post('/api/config', {
                group: 'world:affect',
                values: { 'worlds.affect.realtimeTouchVoice': !rtVoiceOn },
              }, opts);
              affectMsg.textContent = T.saved;
              await loadAll();
            } catch (err) {
              affectMsg.textContent = err instanceof Error ? err.message : String(err);
            }
          },
        }),
      );
      affectBody.append(rtVoiceRow);

      const styleModeRow = ui.rowbar();
      const rawStyleMode = wechatGroup?.values?.['worlds.wechat.styleRewriteMode'];
      const currentStyleMode: 'off' | 'selective' | 'always' =
        rawStyleMode === 'selective' || rawStyleMode === 'always' ? rawStyleMode : 'off';
      const styleModes: ReadonlyArray<{ value: 'off' | 'selective' | 'always'; label: string }> = [
        { value: 'off', label: isEn ? 'Off' : '关闭' },
        { value: 'selective', label: isEn ? 'Selective' : '按需' },
        { value: 'always', label: isEn ? 'Always' : '全量' },
      ];
      styleModeRow.append(
        ui.h('span', 'home-note', isEn ? 'Style Rewrite Mode' : '风格改写模式'),
        ui.h('span', 'grow'),
      );
      for (const sm of styleModes) {
        styleModeRow.append(ui.button(sm.label, {
          size: 'sm',
          variant: currentStyleMode === sm.value ? 'primary' : undefined,
          onClick: async () => {
            affectMsg.textContent = isEn ? 'Saving...' : '保存中…';
            try {
              await post('/api/config', {
                group: wechatGroup?.group.id ?? 'world:wechat',
                values: { 'worlds.wechat.styleRewriteMode': sm.value },
              }, opts);
              affectMsg.textContent = T.saved;
              await loadAll();
            } catch (err) {
              affectMsg.textContent = err instanceof Error ? err.message : String(err);
            }
          },
        }));
      }
      affectBody.append(styleModeRow);
    }

    // 6. Runtime, Proactive, Alarms & Usage
    runtimeBody.replaceChildren();
    const st = statusRes.status === 'fulfilled' ? statusRes.value : null;
    const usageSummary = summarizeUsageTotals(usageRes.status === 'fulfilled' ? usageRes.value : null);
    const proactiveState = proactiveRes.status === 'fulfilled' ? proactiveRes.value : null;
    const alarmsState = alarmsRes.status === 'fulfilled' ? alarmsRes.value : null;

    runtimeBody.append(
      ui.h('p', 'home-note',
        isEn
          ? `Core: ${st?.loop?.paused ? 'Paused' : 'Running'} · Model: ${st?.modelConnection?.model ?? '—'} · Context est: ${st?.loop?.estTokens ?? 0} tokens`
          : `Core 状态：${st?.loop?.paused ? '已暂停' : '运行中'} · 当前模型：${st?.modelConnection?.model ?? '—'} · 上下文估算：${st?.loop?.estTokens ?? 0} tokens`,
      ),
      ui.h('p', 'home-note',
        isEn
          ? `7d Usage: ${usageSummary.calls} calls · Prompt ${usageSummary.promptTokens} / Completion ${usageSummary.completionTokens} tokens · Cost ${usageSummary.costText} ${usageSummary.currency}`
          : `近 7 天用量：${usageSummary.calls} 次调用 · 输入 ${usageSummary.promptTokens} / 输出 ${usageSummary.completionTokens} tokens · 估算费用 ${usageSummary.costText} ${usageSummary.currency}`,
      ),
    );

    const proactiveRow = ui.rowbar();
    if (!mounts.proactive) {
      proactiveRow.append(
        ui.h('span', null, isEn ? 'Proactive & Pomodoro: Unmounted' : '主动陪伴与番茄钟：未挂载'),
        ui.h('span', 'grow'),
        ui.pill(isEn ? 'Unmounted' : '未挂载', 'off'),
      );
      runtimeBody.append(proactiveRow, ui.h('p', 'home-note', T.unmountedHint));
    } else {
      const pom = proactiveState?.pomodoro;
      const pomText = pom?.active
        ? (isEn ? `Pomodoro: ${pom.label || 'Focus'} (${pom.remainingMinutes ?? 0}m left)` : `番茄钟：${pom.label || '专注'}（剩 ${pom.remainingMinutes ?? 0} 分钟）`)
        : (isEn ? 'Pomodoro: Idle' : '番茄钟：空闲');
      const quietText = proactiveState?.quietHours
        ? (isEn ? `Quiet: ${proactiveState.quietHours}` : `免打扰：${proactiveState.quietHours}`)
        : (isEn ? 'Quiet: Off' : '免打扰：关闭');
      proactiveRow.append(
        ui.h('span', null, `${pomText} · ${quietText}`),
        ui.h('span', 'grow'),
        ui.pill(proactiveState?.enabled !== false ? (isEn ? 'Active' : '运行中') : (isEn ? 'Off' : '已关闭'), proactiveState?.enabled !== false ? 'on' : 'off'),
      );
      runtimeBody.append(proactiveRow);
      const ae = proactiveState?.autonomousExplore;
      if (ae) {
        const aeRow = ui.rowbar();
        const openWebPart = ae.openWebEnabled !== false
          ? (isEn
            ? ` · Open-web ${ae.openWebSessionsToday ?? 0}/${ae.openWebMaxSessionsPerDay ?? DEFAULT_AUTONOMOUS_EXPLORE.openWebMaxSessionsPerDay}`
            : ` · 开放探索 ${ae.openWebSessionsToday ?? 0}/${ae.openWebMaxSessionsPerDay ?? DEFAULT_AUTONOMOUS_EXPLORE.openWebMaxSessionsPerDay} 次`)
          : '';
        const aeSummary = isEn
          ? `Autonomous Explore: ${ae.sessionsToday ?? 0}/${ae.maxSessionsPerDay ?? 10}${openWebPart}${ae.lastTriggerKind ? ` · Last: ${ae.lastMode === 'open_web' ? 'open-web/' : ''}${ae.lastTriggerKind}` : ''}`
          : `自主互联网探索：平台 ${ae.sessionsToday ?? 0}/${ae.maxSessionsPerDay ?? 10} 次${openWebPart}${ae.lastTriggerKind ? ` · 最近触发：${ae.lastMode === 'open_web' ? '开放探索/' : ''}${ae.lastTriggerKind}` : ''}`;
        aeRow.append(
          ui.h('span', 'home-note', aeSummary),
          ui.h('span', 'grow'),
          ui.pill(ae.enabled ? (isEn ? 'ON' : '已开启') : (isEn ? 'DORMANT' : '休眠'), ae.enabled ? 'on' : 'off'),
        );
        runtimeBody.append(aeRow);
      }
    }

    const alarms = Array.isArray(alarmsState?.alarms) ? alarmsState.alarms : [];
    runtimeBody.append(
      ui.h('p', 'home-note',
        isEn
          ? `Active Alarms: ${alarms.length}`
          : `生效中唤醒闹钟：${alarms.length} 条`,
      ),
    );
    for (const alarm of alarms.slice(0, 3)) {
      const line = [alarm.at, alarm.daily ? (isEn ? 'Daily' : '每日') : '', alarm.note].filter(Boolean).join(' · ');
      if (line) runtimeBody.append(ui.h('p', 'home-note', `• ${line}`));
    }
  };

  await loadAll();
}

export const solisHubPage: Page = {
  route: 'solis',
  label: T.nav,
  icon: 'bot',
  mount,
};
