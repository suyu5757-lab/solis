import {
  describeImageWithVisionEndpoint,
  extractLocalImageOcr,
  resizeStickerForWeChat,
  stripWatermarkOnlyOcr,
  type WeChatVisionCaptionResult,
  type WeChatVisionEndpoint,
} from './vision.ts';
import { selectOwnerProactiveChannel, type DesktopSnapshot } from '../../proactive/desktop-context.ts';
import type { SocialAmbientMood } from '../../affect/types.ts';
/**
 * WeChat replica World. Owner private messages enter the main session; group and external
 * conversations use isolated cognition without local tools or private context. Outbound actions
 * bind account, chat, message and payload evidence, then revalidate at dispatch.
 * Audio uses file attachments; native voice bubbles and animated stickers require transport support.
 */
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, writeFileSync, realpathSync, statSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, isAbsolute, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import type { ToolCallContext, ToolDef, ToolOutcome, World, WorldEnvPromptVars, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import {
  ALLOWED_WECHAT_REPLICA_BUNDLE_ID,
  isAllowedWeChatReplicaBundle,
  type ActionGate,
} from '../../action-gate.ts';
import { actionReceiptDuplicateKey, type ActionReceiptLedger } from '../../action-receipts.ts';
import { OperationExperienceLog } from '../../growth/operation-experience.ts';
import { detectStyleComplaint, type RecordEpisodicSignalInput } from '../../growth/episodic-feedback.ts';
import { checkOutboundPrivacy } from '../../growth/outbound-privacy-guard.ts';
import type { ModelLanguage } from '../../language.ts';
import type { WeChatTargetEvidence } from '../../task-grants.ts';
import { stripRawWeChatXmlForContext, WeChatEventAnalyzer } from './events.ts';
import {
  analyzeGroupThreads,
  BACKGROUND_HEADER,
  checkPreSendFreshness,
  DEFAULT_WECHAT_CONTEXT_WINDOW_CONFIG,
  extractFutureCommitment,
  isPureWaterChatNoise,
  segmentWeChatContext,
  type ContextAssetExtraction,
  type ExtractedFutureCommitment,
  type ExtractedSocialFact,
  type GroupThreadAnalysis,
  type PreSendFreshnessVerdict,
  classifyWeChatContentDensity,
  classifyWeChatIntent,
  WECHAT_INTENT_GUIDANCE,
  type SegmentedWeChatContext,
  type WeChatContentDensity,
  type WeChatContextMessage,
  type WeChatContextWindowConfig,
  type WeChatConversationThread,
  type WeChatIntentMode,
} from './context-window.ts';
import {
  computeDynamicBubbleGapMs,
  computePacingDecision,
  DEFAULT_WECHAT_PACING_CONFIG,
  enforceTurnBubbleBudget,
  InboundMessageBatcher,
  isAddressedToOtherParticipant,
  isPublicShareOrGroupQuestion,
  splitOutboundBubbles,
  type OutboundBubble,
  type WeChatPacingConfig,
} from './pacing.ts';
import {
  DEFAULT_WECHAT_POLICY,
  hashWeChatPayload,
  isEmergencyMuteCommand,
  parseWeChatIdList,
  WeChatPolicyEngine,
  WeChatDispatchCancelled,
  type CircuitBreakerTransition,
  type NormalizedWeChatPolicyConfig,
  type RateLimitSnapshot,
  type WeChatInboundMessage,
  type WeChatPolicyConfig,
} from './policy.ts';
import {
  buildWeChatPublicSelfCard,
  type WeChatPublicSelfCard,
} from './public-self-card.ts';
import {
  DEFAULT_WECHAT_PROACTIVE_CONFIG,
  WeChatProactiveEngine,
  SERIOUS_OR_SENSITIVE_PATTERN,
  type EngagedFollowUpDecision,
  type GroupContextSample,
  type WeChatGroupEngagedState,
  type WeChatGroupHeat,
  type WeChatProactiveConfig,
  type WeChatWakeupTrigger,
} from './proactive.ts';
import {
  detectStickerFormat,
  distillStickerUsageRule,
  hasStickerSemanticConflict,
  isLowQualityStickerRecord,
  selectPairedStickerForReply,
  splitUsageAndAvoid,
  WeChatStickerVault,
  type StickerFormat,
  type StickerRecallCandidate,
  type StickerRecallOptions,
  type StickerUpsertInput,
  type WeChatStickerRecord,
} from './sticker-vault.ts';
import {
  classifyFamiliarityTier,
  formatSanitizedPresenceHint,
  WeChatSocialStore,
  type FamiliarityTier,
  type SocialGraphProfile,
  type WeChatFollowUpRecord,
} from './social-graph.ts';
import {
  DEFAULT_WECHAT_GROUP_TASK_CONFIG,
  formatLocalDateKey,
  parseWeChatGroupTaskAction,
  validateGroupImagePrompt,
  validatePublicGroupUrl,
  type ParsedGroupTaskAction,
  type WeChatGroupTaskConfig,
  type WeChatGroupTaskExecutor,
} from './group-tasks.ts';
import { WECHAT_OUTBOUND_VOICE_TOOL_DECL, WECHAT_TOOL_DECLS } from './tools.ts';
import {
  buildWeChatOwnerStyleHint,
  DEFAULT_WECHAT_BANNED_PHRASES,
  isWeChatSilentStageDirection,
  mergeWeChatBannedPhrases,
  parseWeChatSocialStage1Output,
  sanitizePseudoHumanBackstory,
  sanitizeWeChatPlainText,
  type WeChatLengthMode,
} from './style.ts';
import { WeChatStyleExemplarStore, type WeChatStyleExemplarBundle } from './style-exemplars.ts';
import { WeChatStyleFeedbackStore } from './style-feedback.ts';
import { rewriteWeChatStyleWithLocalRouter, sanitizeBannedWeChatPhrases, type StyleRewriteMode } from './style-rewriter.ts';
import {
  WeChatBridgeInboundListener,
  WeChatUseStdioTransport,
  isWeChatSubmissionAccepted,
  sanitizeWeChatMediaError,
  type WeChatSendOptions,
  type WeChatTransport,
} from './transport.ts';

export const WECHAT_WORLD_ID = 'wechat';
export const WECHAT_ID = WECHAT_WORLD_ID;
const WECHAT_CONFIG = 'worlds.wechat';

export const DEFAULT_WECHAT_CLI = 'wechat-use';
export const DEFAULT_WECHAT_READ_MCP = 'wechat-mcp';
export const DEFAULT_WECHAT_SEND_MCP = 'wechat-send-mcp';
export const DEFAULT_WECHAT_BRIDGE_PORT = 18400;
export const DEFAULT_WECHAT_TIMEOUT_MS = 30_000;
const MAX_GROUP_BUFFER_PER_CHAT = 40;

const ENV_PROMPT_FILES: Record<ModelLanguage, string> = {
  zh: fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url)),
  en: fileURLToPath(new URL('./ENV_PROMPT.en.md', import.meta.url)),
};

export interface WeChatWorldConfig {
  enabled: boolean;
  cliCommand: string;
  readMcpCommand: string;
  sendMcpCommand: string;
  bridgePort: number;
  inboundEnabled: boolean;
  replicaBundleId: string;
  timeoutMs: number;
  ttsBaseUrl: string;
  ttsVoice: string;
  ttsModel: string;
  autoTranscribeInboundVoice: boolean;
  /** When true, runs Stage-2 text-first sticker pairing after reply text is written (both group & owner DM). Default: false. */
  autoStickerPairingEnabled?: boolean;
  /** When true, allows attaching raw `input_image` blobs in isolated `wechat-social` turns (default false: use Vision Sidecar text). */
  isolatedRawImageInputEnabled?: boolean;
  bannedPhrases?: string[];
  styleRewriteMode?: StyleRewriteMode;
  localStyleModelUrl?: string;
  localStyleModelName?: string;
  styleRewriteAuditLog?: boolean;
  policy: WeChatPolicyConfig;
  pacing: WeChatPacingConfig;
  proactive: WeChatProactiveConfig;
  groupTasks?: WeChatGroupTaskConfig;
}

export function readWeChatConfig(raw: Record<string, unknown> | undefined): WeChatWorldConfig {
  const allowedPrivateUsers = raw?.allowedPrivateUsers !== undefined
    ? parseWeChatIdList(raw.allowedPrivateUsers)
    : [...DEFAULT_WECHAT_POLICY.allowedPrivateUsers];
  const explicitOwners = raw?.ownerIds !== undefined
    ? parseWeChatIdList(raw.ownerIds)
    : [];
  const ownerIds = raw?.ownerIds !== undefined ? explicitOwners : [...DEFAULT_WECHAT_POLICY.ownerIds];
  const allowedGroupChats = raw?.allowedGroupChats !== undefined
    ? parseWeChatIdList(raw.allowedGroupChats)
    : [...DEFAULT_WECHAT_POLICY.allowedGroupChats];
  const replicaRaw = typeof raw?.replicaBundleId === 'string' ? raw.replicaBundleId.trim() : '';
  const replicaBundleId = isAllowedWeChatReplicaBundle(replicaRaw)
    ? replicaRaw
    : ALLOWED_WECHAT_REPLICA_BUNDLE_ID;
  const timeoutRaw = Number(raw?.timeoutMs);
  const bridgePortRaw = Number(raw?.bridgePort);
  const interestTopics = raw?.interestTopics !== undefined
    ? parseWeChatIdList(raw.interestTopics)
    : [...DEFAULT_WECHAT_PROACTIVE_CONFIG.interestTopics];

  return {
    enabled: raw?.enabled !== false,
    cliCommand: typeof raw?.cliCommand === 'string' && raw.cliCommand.trim() ? raw.cliCommand.trim() : DEFAULT_WECHAT_CLI,
    readMcpCommand: typeof raw?.readMcpCommand === 'string' && raw.readMcpCommand.trim() ? raw.readMcpCommand.trim() : DEFAULT_WECHAT_READ_MCP,
    sendMcpCommand: typeof raw?.sendMcpCommand === 'string' && raw.sendMcpCommand.trim() ? raw.sendMcpCommand.trim() : DEFAULT_WECHAT_SEND_MCP,
    bridgePort: Number.isFinite(bridgePortRaw) && bridgePortRaw >= 1024 && bridgePortRaw <= 65535 ? Math.floor(bridgePortRaw) : DEFAULT_WECHAT_BRIDGE_PORT,
    inboundEnabled: raw?.inboundEnabled !== false,
    replicaBundleId,
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw >= 5_000 ? Math.floor(timeoutRaw) : DEFAULT_WECHAT_TIMEOUT_MS,
    ttsBaseUrl: typeof raw?.ttsBaseUrl === 'string' && raw.ttsBaseUrl.trim() ? raw.ttsBaseUrl.trim() : 'http://127.0.0.1:9882',
    ttsVoice: typeof raw?.ttsVoice === 'string' && raw.ttsVoice.trim() ? raw.ttsVoice.trim() : 'n1t2',
    ttsModel: typeof raw?.ttsModel === 'string' && raw.ttsModel.trim() ? raw.ttsModel.trim() : 'mlx-e12-8bit',
    autoTranscribeInboundVoice: raw?.autoTranscribeInboundVoice !== false,
    autoStickerPairingEnabled: raw?.autoStickerPairingEnabled === true,
    isolatedRawImageInputEnabled: raw?.isolatedRawImageInputEnabled === true,
    ...(raw?.bannedPhrases !== undefined ? { bannedPhrases: parseWeChatIdList(raw.bannedPhrases) } : {}),
    styleRewriteMode: raw?.styleRewriteMode === 'selective' || raw?.styleRewriteMode === 'always' ? raw.styleRewriteMode : 'off',
    ...(typeof raw?.localStyleModelUrl === 'string' && raw.localStyleModelUrl.trim() ? { localStyleModelUrl: raw.localStyleModelUrl.trim() } : {}),
    ...(typeof raw?.localStyleModelName === 'string' && raw.localStyleModelName.trim() ? { localStyleModelName: raw.localStyleModelName.trim() } : {}),
    styleRewriteAuditLog: raw?.styleRewriteAuditLog === true,
    policy: {
      allowedPrivateUsers,
      ownerIds,
      allowedGroupChats,
      requireGroupMention: raw?.requireGroupMention !== false,
      groupNaturalReplyEnabled: raw?.groupNaturalReplyEnabled === true,
      rateLimitsEnabled: raw?.rateLimitsEnabled !== false,
      maxMessagesPerMinute: Number.isFinite(Number(raw?.maxMessagesPerMinute))
        ? Math.max(1, Math.min(20, Math.floor(Number(raw?.maxMessagesPerMinute))))
        : DEFAULT_WECHAT_POLICY.maxMessagesPerMinute,
      ...(Number.isFinite(Number(raw?.maxBubblesPerTurn)) ? { maxBubblesPerTurn: Math.floor(Number(raw?.maxBubblesPerTurn)) === 0 ? 0 : Math.max(1, Math.min(4, Math.floor(Number(raw?.maxBubblesPerTurn)))) } : {}),
      ...(Number.isFinite(Number(raw?.maxStickersPerTurn)) ? { maxStickersPerTurn: Math.max(0, Math.min(1, Math.floor(Number(raw?.maxStickersPerTurn)))) } : {}),
      ...(Number.isFinite(Number(raw?.privateShortWindowPerMin)) ? { privateShortWindowPerMin: Math.floor(Number(raw?.privateShortWindowPerMin)) === 0 ? 0 : Math.max(1, Math.min(20, Math.floor(Number(raw?.privateShortWindowPerMin)))) } : {}),
      ...(Number.isFinite(Number(raw?.groupShortWindowPerMin)) ? { groupShortWindowPerMin: Math.floor(Number(raw?.groupShortWindowPerMin)) === 0 ? 0 : Math.max(1, Math.min(15, Math.floor(Number(raw?.groupShortWindowPerMin)))) } : {}),
      ...(Number.isFinite(Number(raw?.longWindow5MinMax)) ? { longWindow5MinMax: Math.floor(Number(raw?.longWindow5MinMax)) === 0 ? 0 : Math.max(5, Math.min(50, Math.floor(Number(raw?.longWindow5MinMax)))) } : {}),
      ...(Number.isFinite(Number(raw?.longWindow1HourMax)) ? { longWindow1HourMax: Math.floor(Number(raw?.longWindow1HourMax)) === 0 ? 0 : Math.max(10, Math.min(200, Math.floor(Number(raw?.longWindow1HourMax)))) } : {}),
      ...(Number.isFinite(Number(raw?.bubbleGapMinMs)) ? { bubbleGapMinMs: Math.max(0, Math.min(15_000, Math.floor(Number(raw?.bubbleGapMinMs)))) } : {}),
      ...(Number.isFinite(Number(raw?.bubbleGapMaxMs)) ? { bubbleGapMaxMs: Math.max(0, Math.min(15_000, Math.floor(Number(raw?.bubbleGapMaxMs)))) } : {}),
      ...(Number.isFinite(Number(raw?.circuitBreakerFailureThreshold)) ? { circuitBreakerFailureThreshold: Math.max(1, Math.min(10, Math.floor(Number(raw?.circuitBreakerFailureThreshold)))) } : {}),
      ...(Number.isFinite(Number(raw?.circuitBreakerConservativePerMin)) ? { circuitBreakerConservativePerMin: Math.max(1, Math.min(5, Math.floor(Number(raw?.circuitBreakerConservativePerMin)))) } : {}),
      sendDelayMs: Number.isFinite(Number(raw?.sendDelayMs))
        ? Math.max(0, Math.min(15_000, Math.floor(Number(raw?.sendDelayMs))))
        : DEFAULT_WECHAT_POLICY.sendDelayMs,
      requireSendApproval: raw?.requireSendApproval !== false,
      emergencyMuteMinutes: Number.isFinite(Number(raw?.emergencyMuteMinutes))
        ? Math.max(1, Math.min(1440, Math.floor(Number(raw?.emergencyMuteMinutes))))
        : DEFAULT_WECHAT_POLICY.emergencyMuteMinutes,
      outboundVoiceEnabled: raw?.outboundVoiceEnabled === true,
    },
    pacing: {
      humanPacingEnabled: raw?.humanPacingEnabled !== false,
      urgentMinMs: Number.isFinite(Number(raw?.urgentMinMs)) ? Math.max(0, Math.floor(Number(raw?.urgentMinMs))) : DEFAULT_WECHAT_PACING_CONFIG.urgentMinMs,
      urgentMaxMs: Number.isFinite(Number(raw?.urgentMaxMs)) ? Math.max(0, Math.floor(Number(raw?.urgentMaxMs))) : DEFAULT_WECHAT_PACING_CONFIG.urgentMaxMs,
      casualMinMs: Number.isFinite(Number(raw?.casualMinMs)) ? Math.max(1000, Math.floor(Number(raw?.casualMinMs))) : DEFAULT_WECHAT_PACING_CONFIG.casualMinMs,
      casualMaxMs: Number.isFinite(Number(raw?.casualMaxMs)) ? Math.max(5000, Math.floor(Number(raw?.casualMaxMs))) : DEFAULT_WECHAT_PACING_CONFIG.casualMaxMs,
      ...(Number.isFinite(Number(raw?.speakerDebounceMs)) ? { speakerDebounceMs: Math.max(0, Math.min(15_000, Number(raw?.speakerDebounceMs))) } : {}),
      inboundBatchWindowMs: Number.isFinite(Number(raw?.inboundBatchWindowMs))
        ? Math.max(0, Math.min(15_000, Math.floor(Number(raw?.inboundBatchWindowMs))))
        : DEFAULT_WECHAT_PACING_CONFIG.inboundBatchWindowMs,
    },
    proactive: {
      enabled: raw?.proactiveEnabled !== false,
      coldGroupGuardEnabled: raw?.coldGroupGuardEnabled !== false,
      groupNaturalReplyEnabled: raw?.groupNaturalReplyEnabled === true,
      ...(Number.isFinite(Number(raw?.groupNaturalReplyCooldownSec))
        ? { groupNaturalReplyCooldownSec: Math.max(0, Math.min(3600, Math.floor(Number(raw?.groupNaturalReplyCooldownSec)))) }
        : {}),
      ...(Number.isFinite(Number(raw?.groupNaturalReplyMaxPerHour))
        ? { groupNaturalReplyMaxPerHour: Math.max(0, Math.min(30, Math.floor(Number(raw?.groupNaturalReplyMaxPerHour)))) }
        : {}),
      silentGroupChatterEnabled: raw?.silentGroupChatterEnabled === true,
      ...(Number.isFinite(Number(raw?.silentGroupIdleMinutes))
        ? { silentGroupIdleMinutes: Math.max(30, Math.min(1440, Math.floor(Number(raw?.silentGroupIdleMinutes)))) }
        : {}),
      ...(Number.isFinite(Number(raw?.silentGroupDayStartHour))
        ? { silentGroupDayStartHour: Math.max(0, Math.min(23, Math.floor(Number(raw?.silentGroupDayStartHour)))) }
        : {}),
      ...(Number.isFinite(Number(raw?.silentGroupDayEndHour))
        ? { silentGroupDayEndHour: Math.max(1, Math.min(24, Math.floor(Number(raw?.silentGroupDayEndHour)))) }
        : {}),
      ...(Number.isFinite(Number(raw?.silentGroupMaxPerDay))
        ? { silentGroupMaxPerDay: Math.max(1, Math.min(10, Math.floor(Number(raw?.silentGroupMaxPerDay)))) }
        : {}),
      quietHoursStart: typeof raw?.quietHoursStart === 'string' && raw.quietHoursStart.trim() ? raw.quietHoursStart.trim() : DEFAULT_WECHAT_PROACTIVE_CONFIG.quietHoursStart,
      quietHoursEnd: typeof raw?.quietHoursEnd === 'string' && raw.quietHoursEnd.trim() ? raw.quietHoursEnd.trim() : DEFAULT_WECHAT_PROACTIVE_CONFIG.quietHoursEnd,
      ownerCooldownMinutes: Number.isFinite(Number(raw?.ownerCooldownMinutes))
        ? Math.max(1, Math.floor(Number(raw?.ownerCooldownMinutes)))
        : DEFAULT_WECHAT_PROACTIVE_CONFIG.ownerCooldownMinutes,
      groupCooldownMinutes: Number.isFinite(Number(raw?.groupCooldownMinutes))
        ? Math.max(5, Math.floor(Number(raw?.groupCooldownMinutes)))
        : DEFAULT_WECHAT_PROACTIVE_CONFIG.groupCooldownMinutes,
      maxGroupIcebreakersPerDay: Number.isFinite(Number(raw?.maxGroupIcebreakersPerDay))
        ? Math.max(1, Math.floor(Number(raw?.maxGroupIcebreakersPerDay)))
        : DEFAULT_WECHAT_PROACTIVE_CONFIG.maxGroupIcebreakersPerDay,
      interestTopics: interestTopics.length > 0 ? interestTopics : [...DEFAULT_WECHAT_PROACTIVE_CONFIG.interestTopics],
    },
    groupTasks: {
      enabled: raw?.groupTasksEnabled !== false,
      webSearchEnabled: raw?.groupWebSearchEnabled !== false,
      webImageGenEnabled: raw?.groupImageGenEnabled !== false,
      requireExplicitMention: raw?.groupTasksRequireMention !== false,
      dailyImageQuotaPerUser: Number.isFinite(Number(raw?.groupImageDailyQuota))
        ? Math.max(1, Math.min(20, Math.floor(Number(raw?.groupImageDailyQuota))))
        : DEFAULT_WECHAT_GROUP_TASK_CONFIG.dailyImageQuotaPerUser,
      imageCooldownMs: Number.isFinite(Number(raw?.groupImageCooldownMs))
        ? Math.max(0, Math.min(600_000, Math.floor(Number(raw?.groupImageCooldownMs))))
        : DEFAULT_WECHAT_GROUP_TASK_CONFIG.imageCooldownMs,
      searchCooldownMs: Number.isFinite(Number(raw?.groupSearchCooldownMs))
        ? Math.max(0, Math.min(300_000, Math.floor(Number(raw?.groupSearchCooldownMs))))
        : DEFAULT_WECHAT_GROUP_TASK_CONFIG.searchCooldownMs,
    },
  };
}

export function wechatConfigGroup(language: Language = 'zh'): ConfigGroup {
  const zh = language === 'zh' || language === 'zh-Hant';
  return {
    id: 'world:wechat',
    owner: 'world:wechat',
    schema: {
      type: 'object',
      title: zh ? '微信独立通道（wechat-use 4.1.9）' : 'Isolated WeChat Channel (wechat-use 4.1.9)',
      properties: {
        [`${WECHAT_CONFIG}.replicaBundleId`]: {
          type: 'string',
          title: zh ? '独立副本 Bundle ID' : 'Dedicated replica Bundle ID',
          description: zh
            ? '仅允许独立的 4.1.9 副本（默认 com.tencent.xinWeChat419WechatUse），主微信 com.tencent.xinWeChat 永久硬拦截。'
            : 'Isolated 4.1.9 replica bundle ID only (default com.tencent.xinWeChat419WechatUse); main WeChat is permanently blocked.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.ownerIds`]: {
          type: 'string',
          title: zh ? '主人微信 ID（允许远程本地写入）' : 'Owner WeChat IDs (local write authorized)',
          description: zh
            ? '仅主人私聊允许通过微信触发日程/笔记/生图落盘等本地写入；其他好友与群友一律硬禁止。示例：filehelper,wxid_owner'
            : 'Only owner private chats may trigger local workspace writes via WeChat. Example: filehelper,wxid_owner',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.allowedPrivateUsers`]: {
          type: 'string',
          title: zh ? '私聊白名单（逗号分隔 chatId）' : 'Allowed private chat IDs (comma-separated)',
          description: zh
            ? '仅白名单内的私聊对象允许收发消息，勿加括号或引号。示例：filehelper,wxid_owner,wxid_friend'
            : 'Whitelisted private chat IDs only (no quotes/brackets). Example: filehelper,wxid_owner,wxid_friend',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.allowedGroupChats`]: {
          type: 'string',
          title: zh ? '群聊白名单（逗号分隔 @chatroom）' : 'Allowed group chat IDs (comma-separated)',
          description: zh
            ? '仅白名单内的群聊允许互动或发送消息（填底层 @chatroom ID，非群名）。示例：12345678901@chatroom'
            : 'Whitelisted group chat IDs (@chatroom, not group names). Example: 12345678901@chatroom',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.requireGroupMention`]: {
          type: 'boolean',
          title: zh ? '群聊仅 @ 唤醒' : 'Require @mention in groups',
          description: zh ? '开启后群聊仅处理明确 @ 本账号的消息（主动破冰引擎受独立冷却保护）。' : 'Only process group messages that explicitly @mention this account.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.requireSendApproval`]: {
          type: 'boolean',
          title: zh ? '发消息前气泡确认' : 'Confirm in pet bubble before sending',
          description: zh ? '开启后每次微信发消息都通过桌宠气泡确认。' : 'Ask for confirmation in the pet bubble before each outbound WeChat message.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.humanPacingEnabled`]: {
          type: 'boolean',
          title: zh ? '不定时拟人回复节奏' : 'Human-paced non-uniform reply rhythm',
          description: zh ? '区分紧急提问与普通闲聊，为闲聊与拍一拍引入自然随机延迟，去除机械秒回感。' : 'Apply natural non-uniform delays to casual replies and pats.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.proactiveEnabled`]: {
          type: 'boolean',
          title: zh ? '开启微信主动沟通与群聊破冰' : 'Enable proactive WeChat outreach & group icebreaking',
          description: zh ? '允许结合心跳/闹钟主动私聊主人，或在白名单群聊命中兴趣话题时克制破冰（受免打扰与冷却保护）。' : 'Allow proactive owner check-ins and rate-limited group icebreakers.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.coldGroupGuardEnabled`]: {
          type: 'boolean',
          title: zh ? '开启群聊冷场保护' : 'Enable cold-group silence guard',
          description: zh ? '关闭后，白名单群聊不再因安静/冷场或未命中热聊门槛被硬拦截发言。' : 'When disabled, whitelisted groups are not blocked by cold/low-activity thresholds.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.rateLimitsEnabled`]: {
          type: 'boolean',
          title: zh ? '开启私聊与群聊限频保护' : 'Enable private & group rate limits',
          description: zh ? '关闭后，取消单轮气泡硬上限、私聊/群聊短窗及全局中长窗限频（仍保留串行队列、主微信硬拦截、白名单与幂等防重发）。' : 'When disabled, bypasses per-turn, private/group short-window, and global long-window rate limits while keeping serial queue, whitelist, and idempotency guards.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.groupNaturalReplyEnabled`]: {
          type: 'boolean',
          title: zh ? '群聊免 @ 自然读空气接茬（Reply Gate）' : 'Natural unmentioned group replies (Reply Gate)',
          description: zh ? '开启后，白名单群无需 @曦 也会读空气自然决定接话或静默（[NO_REPLY]），受冷却与每小时上限保护。' : 'Allows natural context-aware group replies without @mention under cooldown and hourly caps.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.groupNaturalReplyCooldownSec`]: {
          type: 'integer',
          title: zh ? '群聊自然插话冷却秒数（推荐 120–180）' : 'Natural group reply cooldown seconds (recommended 120-180)',
          minimum: 0,
          maximum: 3600,
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.groupNaturalReplyMaxPerHour`]: {
          type: 'integer',
          title: zh ? '群聊每小时自然插话上限（推荐 6–8，0=不限）' : 'Max natural group replies per hour (recommended 6-8, 0=unlimited)',
          minimum: 0,
          maximum: 30,
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.silentGroupChatterEnabled`]: {
          type: 'boolean',
          title: zh ? '安静白名单群白天主动冒泡' : 'Daytime proactive chatter in quiet whitelisted groups',
          description: zh ? '开启后，白名单群在白天长时间安静时，曦可偶尔自己冒泡起个轻松话题（连续无人理自动静默）。' : 'Allows occasional daytime conversation starters in long-quiet whitelisted groups.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.autoStickerPairingEnabled`]: {
          type: 'boolean',
          title: zh ? '开启回复文案自动配表情包' : 'Enable text-first automatic sticker pairing',
          description: zh ? '开启后，私聊与群聊在生成带情绪的轻松回复后，自动匹配 1 张最贴合文案情绪的表情包紧跟发出（没贴切图则不发）。' : 'Automatically pairs a fitting sticker after emotional casual text replies.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.isolatedRawImageInputEnabled`]: {
          type: 'boolean',
          title: zh ? '隔离群聊回合透传原图多模态（默认关闭）' : 'Attach raw input_image in isolated group turns (default off)',
          description: zh
            ? '默认关闭，群聊读图统一走 Vision Sidecar 结构化文字以规避 Core evidence 拦截；仅当主模型支持且不触发证据拦截时按需开启。'
            : 'Off by default: isolated group turns consume structured Vision Sidecar text instead of raw input_image bytes.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.groupTasksEnabled`]: {
          type: 'boolean',
          title: zh ? '允许白名单群友 @曦 受控帮忙（网页搜图/生图）' : 'Allow whitelisted group @mention tasks (read-only search & web image gen)',
          description: zh ? '开启后，所有白名单群内成员显式 @曦 可请求只读网页搜索/网页总结或网页生图（Google Flow Nano Banana 3 主用 / Gemini 兜底），严格隔离本机文件与隐私。' : 'Allows explicit @mention requests in whitelisted groups for read-only web lookup and web image generation (Google Flow Nano Banana 3 primary / Gemini fallback).',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.groupImageDailyQuota`]: {
          type: 'integer',
          title: zh ? '群友每日网页生图配额（每人每天）' : 'Daily group web image quota per user',
          description: zh ? '每位群友每天通过 @曦 最多生成的网页图片张数（默认 5 张，跨重启持久化）。' : 'Max generated web images per group member per day (default 5).',
          minimum: 1,
          maximum: 20,
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.quietHoursStart`]: {
          type: 'string',
          title: zh ? '免打扰开始时间（HH:MM）' : 'Quiet hours start (HH:MM)',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.quietHoursEnd`]: {
          type: 'string',
          title: zh ? '免打扰结束时间（HH:MM）' : 'Quiet hours end (HH:MM)',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.maxMessagesPerMinute`]: {
          type: 'integer',
          title: zh ? '每分钟最大发送条数' : 'Max messages per minute',
          minimum: 1,
          maximum: 10,
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.maxBubblesPerTurn`]: {
          type: 'integer',
          title: zh ? '单轮最多拆气泡条数（1–4）' : 'Max bubbles per reply turn (1-4)',
          description: zh
            ? '允许按回复长短自动拆成 1–4 条短气泡（日常每条 4–15 字），默认 4。'
            : 'Adaptive short-bubble cap per reply turn (1-4, default 4).',
          minimum: 1,
          maximum: 4,
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.bannedPhrases`]: {
          type: 'string',
          title: zh ? '微信禁用表达（逗号分隔，可随时追加）' : 'Banned WeChat phrases (comma-separated)',
          description: zh
            ? '补充你觉得刻意或不自然的词或口癖（已内置如“可以躺了、也稳、闭眼冲”等），逗号分隔即可生效。'
            : 'Additional unnatural phrases to avoid in WeChat replies (comma-separated).',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.styleRewriteMode`]: {
          type: 'string',
          enum: ['off', 'selective', 'always'],
          title: zh ? '本地风格改写模式（off / selective / always）' : 'Local style-rewriter mode (off / selective / always)',
          description: zh
            ? 'off=关闭本地二阶段改写直出主脑原文（默认，零延迟无失真）；selective=仅在命中 AI 客服腔或禁用词时按需改写；always=对全部日常短回复启用本地改写。'
            : 'off=bypass local Stage-2 rewrite (default, zero latency); selective=rewrite only when stiff AI phrasing or banned words hit; always=rewrite all casual short replies.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.localStyleModelUrl`]: {
          type: 'string',
          title: zh ? '本地风格改写路由地址（可选 OpenAI 兼容 /v1）' : 'Local style-rewriter router base URL (optional)',
          description: zh
            ? '例如 http://127.0.0.1:18890/v1；两阶段架构：云端主脑先生成准确内容，再由本地 LoRA 改写路由把日常回复改写成自然大白话（严肃/长回复直通跳过，离线或护栏拦截自动回退）。'
            : 'Optional localhost OpenAI-compatible MLX LoRA style-rewriter router URL (cloud decides content, local router rewrites casual expression with automatic fallback).',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.localStyleModelName`]: {
          type: 'string',
          title: zh ? '本地风格改写模型名称（可选）' : 'Local style-rewriter model name (optional)',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.styleRewriteAuditLog`]: {
          type: 'boolean',
          title: zh ? '开启风格改写成对审计日志（JSONL）' : 'Enable paired style-rewrite audit log (JSONL)',
          description: zh
            ? '默认关闭；开启后将每次改写的原文/改写结果/路由/耗时异步写入 logs/style-rewrite-audit.jsonl（5MB 自动轮转）。'
            : 'Default off; asynchronously appends paired raw/rewritten diagnostics to logs/style-rewrite-audit.jsonl (5 MB rotation).',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.inboundEnabled`]: {
          type: 'boolean',
          title: zh ? '开启实时入站消息监听（wechat-bridge SSE）' : 'Enable inbound SSE listener (wechat-bridge)',
          description: zh
            ? '连接本机 wechat-bridge SSE，仅转发通过私聊白名单或群聊 @mention 门控的新消息。'
            : 'Subscribe to local wechat-bridge SSE and forward only messages passing whitelist and @mention policy.',
          'x-hot': true,
        },
        [`${WECHAT_CONFIG}.bridgePort`]: {
          type: 'integer',
          title: zh ? 'wechat-bridge 本机端口' : 'wechat-bridge local port',
          minimum: 1024,
          maximum: 65535,
          'x-hot': true,
        },
      },
    },
  };
}

export type WeChatSocialActivityKind =
  | 'group_reply'
  | 'engaged_chat'
  | 'sticker_learned'
  | 'pat_received'
  | 'followup_completed';

/** Strictly desensitized social activity pulse emitted from WeChat to Xi's desktop/growth layer. */
export interface WeChatSocialActivitySignal {
  kind: WeChatSocialActivityKind;
  mood: 'playful' | 'warm' | 'excited' | 'calm';
  /** Short privacy-safe Chinese/English highlight with ZERO wxid, chat_id, or private transcripts. */
  highlight: string;
  at: number;
}

export interface WeChatSocialGrowthDigest {
  windowHours: number;
  activeContactsCount: number;
  warmOrCloseFriendsCount: number;
  completedFollowUpsCount: number;
  pendingFollowUpsCount: number;
  learnedStickers: string[];
  sharedMemeHighlights: string[];
  recentOpsLessons: string[];
  /** Single desensitized narrative suitable for desktop proactive banter or Growth review context. */
  summaryText: string | null;
}

export interface WeChatWorldOptions {
  modelLanguage: () => ModelLanguage;
  readConfig: () => WeChatWorldConfig;
  gate: ActionGate;
  receipts: () => ActionReceiptLedger | null;
  confirmSend: (chatId: string, text: string, bundleId: string) => Promise<boolean>;
  experienceLogFile?: string;
  transport?: WeChatTransport;
  outboundRoots?: () => readonly string[];
  retainSocial?: (text: string, meta: { chatId: string; senderId: string; eventId: string; timestamp: string }) => string | null;
  socialSourceVisible?: (documentId: string) => boolean;
  /** Directory for local WeChat SQLite stores (Sticker Vault, Social Graph, Cross-Day Follow-Ups). */
  socialDataDir?: string;
  /** Optional desensitized desktop presence hint supplier (never exposes private apps/window titles). */
  getPresenceHint?: () => string | null;
  getDesktopSnapshot?: () => DesktopSnapshot;
  focusActive?: () => boolean;
  timezone?: () => string;
  /** Optional callback receiving strictly desensitized social activity pulses for desktop affect & banter. */
  onSocialActivity?: (signal: WeChatSocialActivitySignal) => void;
  /** Hot-persists updated comma-separated `allowedGroupChats` into live config and config.json. */
  persistAllowedGroups?: (allowedGroupChatsCsv: string) => void;
  /** Optional read-only multimodal Chat Completions endpoint for decoupled image/sticker captioning & pairing judge. */
  getVisionEndpoint?: () => WeChatVisionEndpoint | null;
  /** Optional sandboxed executor for explicit @曦 group tasks (read-only web lookup & web image gen). */
  groupTaskExecutor?: WeChatGroupTaskExecutor;
  /** Optional callback receiving privacy-safe implicit episodic feedback signals (Phase G0.5). */
  onEpisodicSignal?: (signal: RecordEpisodicSignalInput) => void;
  /** Optional supplier of matured (non-quarantined) WeChat meme topics ready for natural banter recall. */
  getReadyMemes?: (limit?: number) => Array<{ topic: string; summary: string }>;
  /** Optional sanitized surface mood + energy projection (never exposes UnresolvedIssue). */
  getAmbientMoodHint?: () => SocialAmbientMood | null;
  /** Optional desensitized read-only Public Self-Card supplier (never exposes private owner context). */
  getPublicSelfCard?: () => WeChatPublicSelfCard | null;
  /** Optional hook for verified owner private-chat messages (e.g. Creator Ops explicit `#taskId` review commands). */
  onOwnerMessage?: (msg: { chatId: string; senderId: string; text: string }) => string | null;
  /** Optional callback fired after an owner private-chat text reply succeeds (for unified Affect turn sentiment). */
  onOwnerDmSent?: (text: string) => void;
  /** Optional pre-task skill playbooks hint supplier for `wechat` domain. */
  getSkillPlaybooksHint?: () => string | null;
  /** Optional distilled "避免表达 → 自然替代" tone avoidance rules supplier. */
  getInteractionToneNotes?: () => readonly string[];
  /** Optional callback fired after any outbound WeChat text reply succeeds (for lexicon usage tracking). */
  onOutboundReplySent?: (text: string) => void;
}

export class WeChatWorld implements World {
  readonly id = WECHAT_WORLD_ID;
  private readonly instanceId = randomUUID();

  /** Sends an internal review package or circuit-breaker alert to an authorized owner private chat via `wechat_send`. */
  async sendOwnerNotice(payload: { chatId?: string; text: string; imagePath?: string }): Promise<{ ok: boolean; error?: string }> {
    const owners = this.policy.snapshot().ownerIds;
    const requested = payload.chatId?.trim() ?? '';
    const target = (requested && owners.includes(requested))
      ? requested
      : (owners.find((id) => id !== 'filehelper') ?? owners[0] ?? '');
    if (!target) return { ok: false, error: 'no_owner_chat_configured' };
    const sendTool = this.tools().find((t) => t.name === 'wechat_send');
    if (!sendTool) return { ok: false, error: 'wechat_send_unavailable' };
    try {
      const outcome = await sendTool.handler({
        chat_id: target,
        text: payload.text,
        ...(payload.imagePath ? { image_path: payload.imagePath } : {}),
      }, { signal: new AbortController().signal, callId: `creator-notice-${randomUUID()}`, turnId: 'creator-notice', sessionId: 'creator' } as never);
      const failed = typeof outcome === 'object' && outcome !== null && outcome.failed === true;
      const msg = typeof outcome === 'string' ? outcome : outcome.text;
      return failed ? { ok: false, error: msg } : { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  private readonly transport: WeChatTransport;
  private readonly policy: WeChatPolicyEngine;
  private readonly events = new WeChatEventAnalyzer();
  private readonly proactive: WeChatProactiveEngine;
  private readonly batcher: InboundMessageBatcher;
  private readonly engagedBatcher: InboundMessageBatcher;
  private readonly inbound: WeChatBridgeInboundListener;
  private readonly experienceLog: OperationExperienceLog | null;
  private readonly stickerVault: WeChatStickerVault | null;
  private readonly socialStore: WeChatSocialStore | null;
  private readonly styleExemplars: WeChatStyleExemplarStore | null;
  private readonly styleFeedback: WeChatStyleFeedbackStore | null;
  private readonly capturedLoopSegments = new Map<string, number>();
  private readonly groupContextBuffers = new Map<string, GroupContextSample[]>();
  private host: WorldHost | null = null;
  private followUpTimer: ReturnType<typeof setInterval> | null = null;
  private followUpsRunning = false;
  private stickerSyncTimer: ReturnType<typeof setInterval> | null = null;
  private silentChatterTimer: ReturnType<typeof setInterval> | null = null;
  private silentChatterRunning = false;
  private readonly startedAt = Date.now();
  private readonly replyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reactiveChats = new Map<string, { until: number; revision: number; msgId?: string; lastText?: string; intentMode?: WeChatIntentMode }>();
  private readonly socialTails = new Map<string, Promise<void>>();
  private readonly activeSocialChats = new Set<string>();
  private readonly activeSocialTurnStartedAt = new Map<string, number>();
  private readonly lastSocialReplyCompletedAtByChat = new Map<string, number>();
  private readonly pendingSocialTurns = new Map<string, { msg: WeChatInboundMessage; text: string; proactive: boolean; alreadyLogged: boolean; replyGate?: boolean; enqueuedAt?: number }>();
  private readonly visualCache = new Map<string, { outcome: ToolOutcome; filePath: string; format: 'png' | 'gif' | 'jpg' | 'webp'; ocrText: string; caption?: string; detailedCaption?: string; visionMeta?: WeChatVisionCaptionResult }>();
  private readonly visualCacheByMd5 = new Map<string, { outcome: ToolOutcome; filePath: string; format: 'png' | 'gif' | 'jpg' | 'webp'; ocrText: string; caption?: string; detailedCaption?: string; visionMeta?: WeChatVisionCaptionResult }>();
  private readonly failedVisualCooldown = new Map<string, number>();
  private imageFetchTail: Promise<unknown> = Promise.resolve();
  private readonly inFlightVisuals = new Map<string, Promise<{ server_id: string; local_id?: string; md5?: string; ocr_text?: string; caption?: string } | null>>();
  private readonly observeTails = new Map<string, Promise<void>>();
  private groupEventSeq = 0;
  private readonly lastDirectMentionAt = new Map<string, number>();
  private readonly lastDirectMentionSeq = new Map<string, number>();
  private readonly lastInboundAtByChat = new Map<string, number>();
  private readonly lastXiReplyByChat = new Map<string, { text: string; at: number }>();
  private readonly consecutiveHumanTurnsByChat = new Map<string, number>();
  private readonly lastProactiveChatterByChat = new Map<string, { text: string; at: number; replied: boolean; reported: boolean }>();
  private readonly recalledMsgIdsByChat = new Map<string, Map<string, string>>();
  private readonly seenEpisodicInboundKeys = new Set<string>();
  private groupImageJobActive = false;
  private readonly groupTaskJobs = new Set<Promise<void>>();

  private readonly opts: WeChatWorldOptions;

  constructor(opts: WeChatWorldOptions) {
    this.opts = opts;
    this.experienceLog = opts.experienceLogFile ? new OperationExperienceLog(opts.experienceLogFile) : null;
    this.stickerVault = opts.socialDataDir ? new WeChatStickerVault(join(opts.socialDataDir, 'sticker-vault.sqlite')) : null;
    this.socialStore = opts.socialDataDir ? new WeChatSocialStore(join(opts.socialDataDir, 'social-graph.sqlite')) : null;
    this.styleExemplars = opts.socialDataDir ? new WeChatStyleExemplarStore(join(opts.socialDataDir, 'style-exemplars.json')) : null;
    this.styleFeedback = opts.socialDataDir ? new WeChatStyleFeedbackStore(opts.socialDataDir) : null;
    this.policy = new WeChatPolicyEngine(() => this.opts.readConfig().policy);
    this.proactive = new WeChatProactiveEngine(() => this.opts.readConfig().proactive, this.socialStore, opts.timezone, opts.focusActive);
    this.transport = opts.transport ?? new WeChatUseStdioTransport(() => {
      const cfg = this.opts.readConfig();
      return {
        cliCommand: cfg.cliCommand,
        readMcpCommand: cfg.readMcpCommand,
        sendMcpCommand: cfg.sendMcpCommand,
        replicaBundleId: cfg.replicaBundleId,
        timeoutMs: cfg.timeoutMs,
        ttsBaseUrl: cfg.ttsBaseUrl,
        ttsVoice: cfg.ttsVoice,
        ttsModel: cfg.ttsModel,
        voiceOutputDir: join(this.opts.outboundRoots?.()[0] ?? tmpdir(), 'wechat-voice'),
      };
    }, (message, fields) => this.host?.log.warn(message, fields));
    this.batcher = new InboundMessageBatcher(
      (msg) => {
        const cfg = this.opts.readConfig().pacing;
        if (cfg.speakerDebounceMs !== undefined) return cfg.speakerDebounceMs;
        // Keep owner private DM responsive at `inboundBatchWindowMs` (e.g. 1.5s) while giving production group bursts >= 3s to merge
        return (msg?.isGroup && cfg.inboundBatchWindowMs >= 500)
          ? Math.max(cfg.inboundBatchWindowMs, 3_000)
          : cfg.inboundBatchWindowMs;
      },
      (merged, rawCount) => {
        void this.deliverInbound(merged, rawCount);
      },
    );
    this.engagedBatcher = new InboundMessageBatcher(
      (msg) => {
        const cfg = this.opts.readConfig().pacing;
        if (cfg.speakerDebounceMs !== undefined) return cfg.speakerDebounceMs;
        return (msg?.isGroup && cfg.inboundBatchWindowMs >= 500)
          ? Math.max(cfg.inboundBatchWindowMs, 3_000)
          : cfg.inboundBatchWindowMs;
      },
      (merged, rawCount) => {
        void this.deliverEngagedGroupBurst(merged, rawCount);
      },
      () => 12_000,
    );
    this.inbound = new WeChatBridgeInboundListener(
      () => {
        const cfg = this.opts.readConfig();
        return {
          enabled: cfg.enabled && cfg.inboundEnabled,
          bridgePort: cfg.bridgePort,
          replicaBundleId: cfg.replicaBundleId,
          cliCommand: cfg.cliCommand,
          keepaliveListen: !opts.transport && cfg.enabled && cfg.inboundEnabled,
        };
      },
      this.policy,
      (msg) => this.acceptInbound(msg),
      (msg) => { void this.observeGroupMessage(msg); },
      (chatId) => this.cancelPendingChat(chatId),
    );
  }

  private static readonly GROUP_NON_DIRECT_MIN_COOLDOWN_MS = 18_000;

  /** Returns true when a group currently has an in-flight social turn or completed one less than 18s ago. */
  private isGroupNonDirectInCooldownOrFlight(chatId: string, nowMs = Date.now()): boolean {
    if (this.activeSocialChats.has(chatId)) return true;
    if (!this.opts.readConfig().pacing.humanPacingEnabled) return false;
    const lastCompleted = this.lastSocialReplyCompletedAtByChat.get(chatId) ?? 0;
    return lastCompleted > 0 && nowMs - lastCompleted < WeChatWorld.GROUP_NON_DIRECT_MIN_COOLDOWN_MS;
  }

  /** Collects known non-self member display names and aliases in a group (optionally excluding the current speaker). */
  private collectOtherGroupMemberNames(groupId: string, excludeSenderId?: string): string[] {
    const names = new Set<string>();
    const excluded = excludeSenderId?.trim();
    const buf = this.groupContextBuffers.get(groupId) ?? [];
    for (const sample of buf) {
      if (!sample.senderName?.trim()) continue;
      if (sample.senderId === '__xi_self__') continue;
      if (excluded && sample.senderId === excluded) continue;
      names.add(sample.senderName.trim());
    }
    for (const member of this.socialStore?.listChatMemberAliases(groupId) ?? []) {
      if (member.senderId === '__xi_self__') continue;
      if (excluded && member.senderId === excluded) continue;
      for (const n of member.names) {
        if (n.trim()) names.add(n.trim());
      }
    }
    return [...names];
  }

  private inspectEpisodicInbound(chatId: string, msg: WeChatInboundMessage, nowMs: number): void {
    if (msg.fromSelf) return;
    const key = msg.msgId ? `${chatId}:${msg.msgId}` : `${chatId}:${msg.timestamp ?? nowMs}:${msg.text.slice(0, 40)}`;
    if (this.seenEpisodicInboundKeys.has(key)) return;
    this.seenEpisodicInboundKeys.add(key);
    if (this.seenEpisodicInboundKeys.size > 400) {
      const first = this.seenEpisodicInboundKeys.values().next().value;
      if (first) this.seenEpisodicInboundKeys.delete(first);
    }
    const proactive = this.lastProactiveChatterByChat.get(chatId);
    if (proactive && !proactive.replied) {
      if (!proactive.reported && nowMs - proactive.at >= 10 * 60_000) {
        proactive.reported = true;
        this.proactive.recordColdIgnorePenalty(chatId, nowMs);
        this.opts.onEpisodicSignal?.({
          kind: 'proactive_ignored_10m',
          surface: 'wechat',
          rawContext: 'proactive_chatter_ignored_10m',
          xiLastUtterance: proactive.text,
        });
      }
      proactive.replied = true;
    }
    const lastXi = this.lastXiReplyByChat.get(chatId);
    const text = (msg.text ?? '').trim();
    if (!text) return;
    if (isEmergencyMuteCommand(text)) {
      this.consecutiveHumanTurnsByChat.set(chatId, 0);
      this.opts.onEpisodicSignal?.({
        kind: 'urgent_stop',
        surface: 'wechat',
        rawContext: text,
        xiLastUtterance: lastXi?.text,
      });
      return;
    }
    if (detectStyleComplaint(text)) {
      this.consecutiveHumanTurnsByChat.set(chatId, 0);
      if (msg.isGroup || chatId.endsWith('@chatroom')) {
        this.proactive.recordStyleComplaintPenalty(chatId, nowMs);
        this.engagedBatcher.clearChat(chatId);
      }
      this.opts.onEpisodicSignal?.({
        kind: 'style_complaint',
        surface: 'wechat',
        rawContext: text,
        xiLastUtterance: lastXi?.text,
      });
      return;
    }
    if (!this.opts.onEpisodicSignal) return;
    if ((msg.isQuotedMe || (lastXi && nowMs - lastXi.at <= 3 * 60_000)) && /(?:哈哈|笑死|233|乐死|绝了|草|hh{2,})/i.test(text)) {
      this.opts.onEpisodicSignal({
        kind: 'quoted_laugh',
        surface: 'wechat',
        rawContext: text,
      });
    }
    if (lastXi && nowMs - lastXi.at <= 10 * 60_000) {
      const turns = (this.consecutiveHumanTurnsByChat.get(chatId) ?? 0) + 1;
      this.consecutiveHumanTurnsByChat.set(chatId, turns);
      if (turns === 3) {
        this.opts.onEpisodicSignal({
          kind: 'multi_turn_3plus',
          surface: 'wechat',
          rawContext: 'multi_turn_3plus_banter',
        });
      }
    } else {
      this.consecutiveHumanTurnsByChat.set(chatId, 0);
    }
  }

  checkProactiveColdSilence(nowMs = Date.now()): void {
    for (const [chatId, entry] of this.lastProactiveChatterByChat.entries()) {
      if (!entry.replied && !entry.reported && nowMs - entry.at >= 10 * 60_000) {
        entry.reported = true;
        this.proactive.recordColdIgnorePenalty(chatId, nowMs);
        this.opts.onEpisodicSignal?.({
          kind: 'proactive_ignored_10m',
          surface: 'wechat',
          rawContext: 'proactive_chatter_ignored_10m',
          xiLastUtterance: entry.text,
        });
      }
    }
  }

  /** Strips XML/placeholder emoji markers so batched "text + emoji" turns are never misclassified as pure emoji. */
  private stripEmojiPlaceholders(text: string): string {
    return text
      .replace(/<\?xml[\s\S]*?<\/msg>/gi, (block) => (/<emoji\b/i.test(block) ? '' : block))
      .replace(/<msg\b[\s\S]*?<\/msg>/gi, (block) => (/<emoji\b/i.test(block) ? '' : block))
      .replace(/<emoji\b[\s\S]*?(?:<\/emoji>|\/?>)/gi, '')
      .replace(/\[(?:动画表情|表情|表情包|sticker|emoji)\]/gi, '')
      .trim();
  }

  /** Returns true when a group message is a non-self pat, recall, or pure emoji/sticker with no substantive text. */
  private isPassiveOnlyGroupSignal(
    msg: WeChatInboundMessage,
    mediaKind?: string,
    parsedKind?: string,
    selfAccountId?: string,
  ): boolean {
    if (this.policy.isDirectWakeup(msg)) return false;
    if (parsedKind === 'recall') return true;
    const isOtherPat = Boolean(msg.pattedTargetId && (!selfAccountId || msg.pattedTargetId !== selfAccountId) && !msg.isPattedMe)
      || (parsedKind === 'pat' && !msg.isPattedMe);
    if (isOtherPat) return true;
    if (this.stripEmojiPlaceholders(msg.text).length > 0) return false;
    return mediaKind === 'emoji'
      || /\[(?:动画表情|表情|表情包|sticker|emoji)\]|<emoji\b/i.test(msg.text);
  }

  /** Anti-spam hard lock: true when the latest substantive group message in buffer is already Xi's own reply. */
  private isLatestGroupMessageFromSelf(chatId: string): boolean {
    const buf = this.groupContextBuffers.get(chatId) ?? [];
    for (let i = buf.length - 1; i >= 0; i -= 1) {
      const m = buf[i]!;
      if (m.senderId === '__xi_self__') return true;
      const t = m.text.trim();
      const nonEmojiText = this.stripEmojiPlaceholders(t);
      if (m.mediaKind === 'emoji' && nonEmojiText.length === 0) continue;
      if (
        !t
        || nonEmojiText.length === 0
        || /^(?:\[拍一拍\]|\[[^\]\n]+撤回了一条消息\]|["“][^"”]+["”]\s*(?:拍了拍|撤回了一条消息))/.test(t)
      ) {
        continue;
      }
      return false;
    }
    return false;
  }

  /** Formats visual summary lines using mutual fallback: rich Vision caption (>=60 chars) suppresses redundant flat OCR. */
  private formatVisualSummaryLines(caption?: string, ocrText?: string): string[] {
    const cleanCaption = caption?.trim() ?? '';
    const cleanOcr = ocrText?.trim() ?? '';
    if (cleanCaption.length >= 60) {
      return [`[图片画面]: ${cleanCaption.slice(0, 750)}`];
    }
    return [
      ...(cleanCaption ? [`[图片画面]: ${cleanCaption.slice(0, 750)}`] : []),
      ...(cleanOcr ? [`[图片自动识别文字]: ${cleanOcr.slice(0, 1200)}`] : []),
    ];
  }

  acceptInbound(msg: WeChatInboundMessage): void {
    if (!this.opts.readConfig().enabled) return;
    if (!msg.fromSelf) {
      this.lastInboundAtByChat.set(msg.chatId, Date.now());
      this.inspectEpisodicInbound(msg.chatId, msg, msg.timestamp ?? Date.now());
    }
    if (!this.policy.shouldProcessInbound(msg)) {
      if (this.policy.isChatMuted(msg.chatId)) this.cancelPendingChat(msg.chatId);
      return;
    }
    this.proactive.recordInbound(msg.chatId);
    const parsed = this.events.analyze(msg, undefined, false);
    if (msg.isGroup || msg.chatId.endsWith('@chatroom')) {
      const groupId = (msg.groupId || msg.chatId).trim();
      const msgTs = msg.timestamp ?? Date.now();
      const mentionSeq = ++this.groupEventSeq;
      this.lastDirectMentionSeq.set(`${groupId}::${msg.senderId}`, mentionSeq);
      this.lastDirectMentionAt.set(`${groupId}::${msg.senderId}`, msgTs);

      this.pushGroupSample(groupId, msg, parsed.media?.kind);
      if (this.policy.isDirectWakeup(msg)) {
        const trigger: WeChatWakeupTrigger = parsed.kind === 'pat' ? 'pat' : parsed.kind === 'quote' ? 'quote' : 'mention';
        this.proactive.recordGroupWakeup(groupId, trigger, new Date(msgTs), msg.senderId);
        if (trigger === 'pat') {
          this.opts.onSocialActivity?.({
            kind: 'pat_received',
            mood: 'playful',
            highlight: '刚刚在微信群里被人轻轻拍了拍，心情挺俏皮。',
            at: msgTs,
          });
        }
      }
    }
    if (parsed.kind === 'recall') {
      this.cancelPendingChat(msg.chatId);
      this.policy.invalidateChat(msg.chatId);
      this.batcher.enqueue(msg, true);
      return;
    }
    if (parsed.kind === 'pat') {
      this.batcher.enqueue(msg, true);
      return;
    }
    if (this.policy.isChatMuted(msg.chatId)) { this.cancelPendingChat(msg.chatId); return; }
    this.batcher.enqueue(msg);
  }


  private pushGroupSample(groupId: string, msg: WeChatInboundMessage, mediaKind?: string): GroupContextSample[] {
    const buf = this.groupContextBuffers.get(groupId) ?? [];
    const previous = buf.at(-1);
    if (previous && (msg.timestamp ?? Date.now()) - previous.timestamp > 15 * 60_000) this.captureEndedTopic(groupId, buf);
    buf.push({
      senderId: msg.senderId || 'unknown',
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      text: msg.text,
      timestamp: msg.timestamp ?? Date.now(),
      ...(msg.msgId ? { msgId: msg.msgId } : {}),
      ...(mediaKind ? { mediaKind } : {}),
      ...(msg.quotedSender ? { quotedSender: msg.quotedSender } : {}),
      ...(msg.quotedSenderId ? { quotedSenderId: msg.quotedSenderId } : {}),
      ...(msg.quotedText ? { quotedText: msg.quotedText } : {}),
      ...(msg.isQuotedMe ? { isQuotedMe: true } : {}),
      ...(msg.isMentionedMe ? { isMentionedMe: true } : {}),
    });
    if (buf.length > MAX_GROUP_BUFFER_PER_CHAT) {
      buf.splice(0, buf.length - MAX_GROUP_BUFFER_PER_CHAT);
    }
    this.groupContextBuffers.set(groupId, buf);
    return buf;
  }

  private captureEndedTopic(chatId: string, messages: readonly GroupContextSample[]): void {
    const lastAt = messages.at(-1)?.timestamp;
    if (!lastAt || (this.capturedLoopSegments.get(chatId) ?? 0) >= lastAt) return;
    this.capturedLoopSegments.set(chatId, lastAt);
    for (const entry of messages.slice(-5)) {
      const cleanLine = entry.text.replace(/\[图片自动识别文字\]:[\s\S]*$/g, '').trim();
      if (!cleanLine || cleanLine.length > 140) continue;
      if (!/买了|打算|准备|卡在|还没|待会|晚上.*去/.test(cleanLine) || SERIOUS_OR_SENSITIVE_PATTERN.test(cleanLine)) continue;
      const sourceId = this.retainMessageAssets({ chatId, senderId: entry.senderId, isGroup: chatId.endsWith('@chatroom'),
        isMentionedMe: false, fromSelf: false, text: cleanLine, timestamp: entry.timestamp });
      this.socialStore?.addOpenLoop(chatId, cleanLine, entry.timestamp, sourceId);
    }
  }

  private async maybeTranscribeVoice(parsed: ReturnType<WeChatEventAnalyzer['analyze']>): Promise<string> {
    const cfg = this.opts.readConfig();
    if (parsed.kind !== 'voice' || !cfg.autoTranscribeInboundVoice || !parsed.media?.serverId) return '';
    const tr = await this.transport.transcribeAudio(parsed.media.serverId, 'zh').catch(() => null);
    if (tr?.ok && tr.transcript) {
      return `[自动语音转写]: ${tr.transcript}`;
    }
    if (tr) {
      return `[语音转写不可用:${tr.failureReason ?? 'transport'}]: ${tr.rawText}`;
    }
    return '';
  }

  private visualKey(chatId: string, serverId: string): string { return `${chatId}:${serverId}`; }

  /** Serializes raw `getImage` CLI fetches to avoid `snapshot busy`, while OCR & Vision Sidecar run concurrently. */
  private withImageFetchLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.imageFetchTail.catch(() => undefined).then(fn);
    this.imageFetchTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async prepareVisual(
    msg: WeChatInboundMessage,
    opts?: { maxRetries?: number; isBackfill?: boolean },
  ): Promise<{ server_id: string; local_id?: string; md5?: string; ocr_text?: string; caption?: string } | null> {
    const parsed = this.events.analyze(msg, undefined, false);
    if (!['image', 'emoji'].includes(parsed.media?.kind ?? '') || !parsed.media?.serverId || !this.opts.socialDataDir) return null;
    const serverId = parsed.media.serverId;
    const localId = parsed.media.localId;
    const md5 = parsed.media.md5?.trim().toLowerCase() || undefined;
    const key = this.visualKey(msg.chatId, serverId);
    if (this.visualCache.has(key)) {
      const cached = this.visualCache.get(key);
      return {
        server_id: serverId,
        ...(localId ? { local_id: localId } : {}),
        ...(md5 ? { md5 } : {}),
        ...(cached?.ocrText ? { ocr_text: cached.ocrText } : {}),
        ...(cached?.caption ? { caption: cached.caption } : {}),
      };
    }
    if (md5 && this.visualCacheByMd5.has(md5)) {
      const md5Cached = this.visualCacheByMd5.get(md5)!;
      this.visualCache.set(key, md5Cached);
      if (this.visualCache.size > 64) this.visualCache.delete(this.visualCache.keys().next().value!);
      return {
        server_id: serverId,
        ...(localId ? { local_id: localId } : {}),
        md5,
        ...(md5Cached.ocrText ? { ocr_text: md5Cached.ocrText } : {}),
        ...(md5Cached.caption ? { caption: md5Cached.caption } : {}),
      };
    }
    const failedUntil = this.failedVisualCooldown.get(key) ?? 0;
    if (failedUntil > Date.now()) return null;
    if (failedUntil > 0) this.failedVisualCooldown.delete(key);

    const existing = this.inFlightVisuals.get(key);
    if (existing) return existing;

    const maxRetries = opts?.maxRetries !== undefined ? Math.max(0, Math.floor(opts.maxRetries)) : 3;
    const recordFailureCooldown = opts?.isBackfill === true;

    const task = (async () => {
      const host = this.host;
      const revision = this.policy.chatRevision(msg.chatId);
      const current = () => this.host === host && this.opts.readConfig().enabled
        && !this.policy.isChatMuted(msg.chatId) && this.policy.chatRevision(msg.chatId) === revision;
      const fetchOnce = async () => {
        try {
          const result = await this.withImageFetchLock(() => this.transport.getImage({
            chatId: msg.chatId,
            mediaKind: parsed.media?.kind === 'emoji' ? 'emoji' : 'image',
            serverId,
            ...(localId ? { localId } : {}),
            ...(md5 ? { md5 } : {}),
            ...(parsed.media?.emojiCdnUrl ? { emojiCdnUrl: parsed.media.emojiCdnUrl } : {}),
            ...(parsed.media?.emojiEncryptUrl ? { emojiEncryptUrl: parsed.media.emojiEncryptUrl } : {}),
            ...(parsed.media?.emojiAesKey ? { emojiAesKey: parsed.media.emojiAesKey } : {}),
          }));
          if (!current()) return null;
          if (result.isError) {
            host?.log.warn('WeChat inbound media fetch failed', { localId, serverId,
              ...sanitizeWeChatMediaError({ message: result.text }) });
            return null;
          }
          const mediaDir = parsed.media?.kind === 'emoji'
            ? join(this.opts.socialDataDir!, 'stickers')
            : join(this.opts.socialDataDir!, 'media-cache');
          const outcome = formatWeChatMediaOutcome(result.text, serverId, mediaDir);
          if (!outcome.blobs?.length) {
            host?.log.warn('WeChat inbound media pending', { localId, serverId, summary: 'No decoded image bytes returned' });
            return null;
          }
          return outcome;
        } catch (error) {
          host?.log.warn('WeChat inbound media fetch failed', { localId, serverId, ...sanitizeWeChatMediaError(error) });
          return null;
        }
      };
      let outcome = await fetchOnce();
      if (parsed.media?.kind === 'image' && maxRetries > 0) {
        for (const delayMs of [1_800, 3_000, 4_500].slice(0, maxRetries)) {
          if (outcome || !current()) break;
          await new Promise(resolve => setTimeout(resolve, delayMs));
          if (!current()) return null;
          outcome = await fetchOnce();
        }
      }
      if (!outcome || !current()) {
        if (recordFailureCooldown) {
          this.failedVisualCooldown.set(key, Date.now() + 75_000);
          if (this.failedVisualCooldown.size > 128) this.failedVisualCooldown.delete(this.failedVisualCooldown.keys().next().value!);
        }
        host?.log.warn('WeChat inbound media unavailable', { localId, serverId, kind: parsed.media?.kind });
        return null;
      }
      const content = JSON.parse(outcome.text).content as { savedPath?: string; mimeType?: string }[];
      const saved = content.find(item => item.savedPath && item.mimeType?.startsWith('image/'));
      if (!saved?.savedPath) return null;
      const format: 'png' | 'gif' | 'jpg' | 'webp' = saved.mimeType === 'image/gif' ? 'gif' : saved.mimeType === 'image/jpeg' ? 'jpg' : saved.mimeType === 'image/webp' ? 'webp' : 'png';
      const contentMd5 = md5 || (() => {
        try { return createHash('md5').update(readFileSync(saved.savedPath)).digest('hex').toLowerCase(); } catch { return undefined; }
      })();
      if (contentMd5 && this.visualCacheByMd5.has(contentMd5)) {
        const md5Cached = this.visualCacheByMd5.get(contentMd5)!;
        const entry = { ...md5Cached, outcome, filePath: saved.savedPath, format };
        this.visualCache.set(key, entry);
        this.failedVisualCooldown.delete(key);
        if (this.visualCache.size > 64) this.visualCache.delete(this.visualCache.keys().next().value!);
        return {
          server_id: serverId,
          ...(localId ? { local_id: localId } : {}),
          md5: contentMd5,
          ...(entry.ocrText ? { ocr_text: entry.ocrText } : {}),
          ...(entry.caption ? { caption: entry.caption } : {}),
        };
      }
      // Run local OCR and decoupled Vision Sidecar truly concurrently once bytes are saved locally
      const visionEndpoint = this.opts.getVisionEndpoint?.() ?? null;
      const precedingMessages = (this.groupContextBuffers.get(msg.chatId) ?? []).slice(-4).map((m) => m.text);
      const [ocrText, described] = await Promise.all([
        extractLocalImageOcr(saved.savedPath),
        visionEndpoint && format !== 'gif'
          ? describeImageWithVisionEndpoint({
              filePath: saved.savedPath,
              mimeType: saved.mimeType,
              purpose: parsed.media?.kind === 'emoji' ? 'sticker' : 'photo',
              precedingMessages,
              endpoint: visionEndpoint,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!current()) return null;
      const caption = described?.caption ?? '';
      const visionMeta: WeChatVisionCaptionResult | undefined = described?.caption ? described : undefined;
      const effectiveOcr = ocrText || visionMeta?.ocrText || '';
      const cacheEntry = { outcome, filePath: saved.savedPath, format, ocrText: effectiveOcr, ...(caption ? { caption } : {}), ...(visionMeta ? { visionMeta } : {}) };
      this.visualCache.set(key, cacheEntry);
      this.failedVisualCooldown.delete(key);
      if (this.visualCache.size > 64) this.visualCache.delete(this.visualCache.keys().next().value!);
      if (contentMd5) {
        this.visualCacheByMd5.set(contentMd5, cacheEntry);
        if (this.visualCacheByMd5.size > 64) this.visualCacheByMd5.delete(this.visualCacheByMd5.keys().next().value!);
      }
      return {
        server_id: serverId,
        ...(localId ? { local_id: localId } : {}),
        ...(contentMd5 ? { md5: contentMd5 } : {}),
        ...(effectiveOcr ? { ocr_text: effectiveOcr } : {}),
        ...(caption ? { caption } : {}),
      };
    })();
    this.inFlightVisuals.set(key, task);
    try {
      return await task;
    } finally {
      if (this.inFlightVisuals.get(key) === task) this.inFlightVisuals.delete(key);
    }
  }

  private retainMessageAssets(msg: WeChatInboundMessage): string | null {
    const assets = segmentWeChatContext([{ senderId: msg.senderId, senderName: msg.senderName, text: msg.text,
      timestamp: msg.timestamp ?? Date.now() }], (msg.timestamp ?? Date.now()) + 16 * 60_000,
      { timezone: this.opts.timezone?.() }).extractedAssets;
    if (isPureWaterChatNoise(msg.text)) return null;
    let sourceId: string | null = null;
    if (assets.facts.length || assets.futureCommitments.length) sourceId = this.opts.retainSocial?.(msg.text, {
      chatId: msg.chatId, senderId: msg.senderId, eventId: msg.msgId ?? randomUUID(),
      timestamp: new Date(msg.timestamp ?? Date.now()).toISOString(),
    }) ?? null;
    if (!this.opts.socialSourceVisible || sourceId) {
      for (const commitment of assets.futureCommitments) this.socialStore?.scheduleCommitment(msg.chatId, commitment, Date.now(), sourceId);
    }
    return sourceId;
  }

  private async learnSticker(msg: WeChatInboundMessage, media: { server_id: string; ocr_text?: string; caption?: string } | null): Promise<string | null> {
    if (!media || !this.stickerVault) return null;
    const parsedMedia = this.events.analyze(msg, undefined, false).media;
    if (parsedMedia?.kind !== 'emoji') return null;
    const cachedBefore = this.visualCache.get(this.visualKey(msg.chatId, media.server_id));
    // Fast pre-learn dedup: skip redundant tagging when this sticker is already indexed
    const isOwnerDm = this.policy.canTriggerLocalWrite(msg);
    const targetScope = isOwnerDm ? 'global' : msg.chatId;
    if (this.stickerVault.hasSticker({
      xmlMd5: parsedMedia.md5,
      filePath: cachedBefore?.filePath,
      scope: targetScope,
    })) {
      return null;
    }
    const host = this.host;
    const revision = this.policy.chatRevision(msg.chatId);
    const precedingMessages = (this.groupContextBuffers.get(msg.chatId) ?? []).slice(-5).map(m => m.text);
    let learned: Record<string, unknown> = {};
    if (cachedBefore?.visionMeta?.caption) {
      learned = {
        ocr_text: cachedBefore.visionMeta.ocrText ?? cachedBefore.ocrText,
        visual_vibe: cachedBefore.visionMeta.caption,
        emotion_tags: cachedBefore.visionMeta.emotionTags,
        usage_rule: cachedBefore.visionMeta.usageRule,
        avoid_when: cachedBefore.visionMeta.avoidWhen,
        tone_level: cachedBefore.visionMeta.toneLevel,
      };
    } else if (host?.cognition) {
      const answer = await host.cognition.request({ brief: JSON.stringify({ purpose: 'learn_sticker', chatId: msg.chatId,
        precedingMessages, media: [media] }), tools: ['wechat_get_image'] });
      if (this.host !== host || this.policy.chatRevision(msg.chatId) !== revision || 'error' in answer) return null;
      try {
        const parsedJson = JSON.parse(answer.text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
        if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
          learned = parsedJson as Record<string, unknown>;
        }
      } catch { /* Fall back to OCR / preceding-context distillation below */ }
    }
    const cached = this.visualCache.get(this.visualKey(msg.chatId, media.server_id));
    if (!cached) return null;
    const ocrText = stripWatermarkOnlyOcr(typeof learned.ocr_text === 'string' && learned.ocr_text.trim()
      ? learned.ocr_text
      : (cached.ocrText || '')).slice(0, 500);
    const emotionTags = Array.isArray(learned.emotion_tags)
      ? learned.emotion_tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).slice(0, 8)
      : [];
    const fallbackRule = (ocrText || precedingMessages.length > 0)
      ? distillStickerUsageRule(precedingMessages, emotionTags, ocrText || undefined)
      : '';
    const visualVibe = (typeof learned.visual_vibe === 'string' && learned.visual_vibe.trim()
      ? learned.visual_vibe
      : (cached.caption || (ocrText ? `带字表情包「${ocrText.slice(0, 32)}」` : ''))).slice(0, 500);
    const usageRule = (typeof learned.usage_rule === 'string' && learned.usage_rule.trim()
      ? learned.usage_rule
      : fallbackRule).slice(0, 500);
    const avoidWhen = typeof learned.avoid_when === 'string' ? learned.avoid_when.trim().slice(0, 300) : '';
    const toneLevel = learned.tone_level === 'playful' || learned.tone_level === 'sarcastic' ? learned.tone_level : 'mild';
    // Quality gate: refuse to poison StickerVault with blind/unreadable placeholder entries
    if (!visualVibe || !usageRule) return null;
    if (isLowQualityStickerRecord({ emotion_tags: emotionTags, usage_rule: usageRule, visual_vibe: visualVibe, ocr_text: ocrText })) {
      host?.log.info('Skipped low-quality/unreadable sticker during learning', { chatId: msg.chatId, serverId: media.server_id });
      return null;
    }
    const sourceId = this.opts.retainSocial?.(`${msg.text}\n[image server_id=${media.server_id}]`, { chatId: msg.chatId,
      senderId: msg.senderId, eventId: msg.msgId ?? media.server_id, timestamp: new Date(msg.timestamp ?? Date.now()).toISOString() }) ?? null;
    if (this.opts.socialSourceVisible && !sourceId) return null;
    this.stickerVault.upsertSticker({ filePath: cached.filePath, format: cached.format,
      ...(parsedMedia.md5 ? { xmlMd5: parsedMedia.md5 } : {}),
      ocrText, visualVibe, usageRule, ...(avoidWhen ? { avoidWhen } : {}), emotionTags, toneLevel, precedingMessages,
      scope: targetScope, sourceSenderId: msg.senderId, sourceDocumentId: sourceId ?? undefined });
    this.socialStore?.recordInteraction(msg.chatId, msg.senderId, msg.senderName, { sharedMeme: usageRule });
    const memeCue = ocrText ? `「${ocrText.slice(0, 16)}」` : (emotionTags[0] ? `[${emotionTags[0]}]` : '新梗图');
    this.opts.onSocialActivity?.({
      kind: 'sticker_learned',
      mood: 'excited',
      highlight: `刚刚在微信里现学了一张好玩的新表情包${memeCue}（${usageRule.slice(0, 32)}）`,
      at: Date.now(),
    });
    return sourceId;
  }

  private formatInboundRawTextWithQuote(
    msg: Pick<WeChatInboundMessage, 'chatId' | 'quotedText' | 'quotedSender' | 'quotedSenderId' | 'quotedServerId'>,
    bodyText: string,
  ): string {
    let q = msg.quotedText?.trim();
    if (!q) return bodyText;
    if (bodyText.trimStart().startsWith('[引用')) return bodyText;
    // Enrich generic quoted `[图片]` / `[表情包]` by exact `svrid` first, then fallback to sender's latest media
    if (/^\[(?:图片|表情包)\]$/.test(q) && msg.chatId) {
      let summary = '';
      const quotedSvr = msg.quotedServerId?.trim();
      if (quotedSvr) {
        const cached = this.visualCache.get(this.visualKey(msg.chatId, quotedSvr));
        summary = (cached?.caption || cached?.ocrText || '').replace(/\s+/g, ' ').trim();
        if (!summary) {
          const buf = this.groupContextBuffers.get(msg.chatId) ?? [];
          const exactHit = [...buf].reverse().find((m) => m.msgId === quotedSvr);
          if (exactHit) {
            const capMatch = exactHit.text.match(/\[图片画面\]:\s*([^\n]+)/) ?? exactHit.text.match(/\[图片自动识别文字\]:\s*([^\n]+)/);
            if (capMatch?.[1]) summary = capMatch[1].trim();
          }
        }
      }
      if (!summary) {
        const buf = this.groupContextBuffers.get(msg.chatId) ?? [];
        const senderHint = msg.quotedSender?.trim();
        const senderIdHint = msg.quotedSenderId?.trim();
        const hit = [...buf].reverse().find((m) =>
          ((!senderHint && !senderIdHint)
            || (senderIdHint && m.senderId === senderIdHint)
            || (senderHint && (m.senderName === senderHint || m.senderId === senderHint)))
          && (/\[图片画面\]:|\[图片自动识别文字\]:/.test(m.text) || m.mediaKind === 'image' || m.mediaKind === 'emoji'),
        );
        if (hit) {
          const capMatch = hit.text.match(/\[图片画面\]:\s*([^\n]+)/) ?? hit.text.match(/\[图片自动识别文字\]:\s*([^\n]+)/);
          if (capMatch?.[1]) summary = capMatch[1].trim();
        }
      }
      if (summary) {
        q = `${q.slice(0, -1)}: ${summary.slice(0, 120)}]`;
      }
    }
    const who = msg.quotedSender?.trim() || '消息';
    return `[引用 ${who}：「${q.slice(0, 240)}」] ${bodyText}`;
  }

  /** Masks a recalled message in the active group buffer and tracks its msgId so rawEvents never leak it. */
  private maskRecalledMessage(chatId: string, actor: string, recalledMsgId?: string, senderId?: string, nowMs = Date.now()): void {
    const label = `[${actor || '某人'}撤回了一条消息]`;
    const targetId = recalledMsgId?.trim();
    if (targetId) {
      let map = this.recalledMsgIdsByChat.get(chatId);
      if (!map) {
        map = new Map<string, string>();
        this.recalledMsgIdsByChat.set(chatId, map);
      }
      map.set(targetId, actor || '某人');
      if (map.size > 100) {
        const oldest = map.keys().next().value;
        if (oldest) map.delete(oldest);
      }
    }
    const buf = this.groupContextBuffers.get(chatId);
    if (!buf || buf.length === 0) return;
    if (targetId) {
      for (const entry of buf) {
        if (entry.msgId === targetId) {
          entry.text = label;
          entry.mediaKind = undefined;
        }
      }
      return;
    }
    // Fallback when bridge omits recalledMsgId: mask the most recent non-self message by same sender within 2m
    for (let i = buf.length - 1; i >= 0; i -= 1) {
      const entry = buf[i]!;
      if (entry.senderId === '__xi_self__') continue;
      if (nowMs - entry.timestamp > 2 * 60_000) break;
      if (!senderId || entry.senderId === senderId || entry.senderName === actor) {
        entry.text = label;
        entry.mediaKind = undefined;
        break;
      }
    }
  }

  /** Observes a non-mentioned whitelisted group message: transcribes voice, records group context, and handles Engaged/SSE heat. */
  async observeGroupMessage(msg: WeChatInboundMessage): Promise<void> {
    const groupId = (msg.groupId || msg.chatId).trim();
    if (!groupId || msg.fromSelf || !this.policy.snapshot().allowedGroupChats.includes(groupId) || !this.opts.readConfig().enabled || this.policy.isChatMuted(groupId)) return;
    this.lastInboundAtByChat.set(groupId, Date.now());
    this.inspectEpisodicInbound(groupId, msg, msg.timestamp ?? Date.now());
    this.proactive.recordInbound(groupId);
    const msgTs = msg.timestamp ?? Date.now();
    const mySeq = ++this.groupEventSeq;
    const host = this.host;
    const revision = this.policy.chatRevision(groupId);
    const current = () => this.host === host && !this.policy.isChatMuted(groupId) && this.policy.chatRevision(groupId) === revision;
    const observationId = randomUUID();
    const initialParsed = this.events.analyze(msg, undefined, false);
    if (initialParsed.kind === 'recall') {
      this.maskRecalledMessage(groupId, initialParsed.recall?.actor || msg.senderName || '某人', msg.recalledMsgId, msg.senderId, msgTs);
    }
    const initialSource = this.retainMessageAssets(msg);
    const initialRawText = this.formatInboundRawTextWithQuote(msg, msg.text);
    const initialBuf = this.pushGroupSample(groupId, { ...msg, text: initialRawText }, initialParsed.media?.kind);
    const sample = initialBuf.at(-1)!;
    const who = msg.senderName ? `${msg.senderName} (${msg.senderId || groupId})` : (msg.senderId || groupId);
    const rawMedia = initialParsed.media?.serverId ? { server_id: initialParsed.media.serverId,
      ...(initialParsed.media.localId ? { local_id: initialParsed.media.localId } : {}),
      ...(initialParsed.media.md5 ? { md5: initialParsed.media.md5 } : {}),
    } : undefined;
    const rawMeta = {
      chatId: groupId, senderId: msg.senderId,
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      domain: 'social-context', observed: true, observationId, rawText: initialRawText,
      ...(rawMedia ? { media: rawMedia, serverId: rawMedia.server_id } : {}),
      ...(initialParsed.media?.localId ? { localId: initialParsed.media.localId } : {}),
      ...(initialParsed.media?.md5 ? { mediaMd5: initialParsed.media.md5 } : {}),
      ...(initialParsed.media?.kind ? { mediaKind: initialParsed.media.kind } : {}),
      ...(initialSource ? { sourceId: initialSource } : {}),
      ...(msg.msgId ? { msgId: msg.msgId } : {}),
    };
    // Text and scoped media references enter history before slow decoding can hold the observation queue.
    const rawPersisted = host?.pushEvent({ type: 'wechat.social-message', source: this.id, origin: 'external',
      ts: new Date(msgTs).toISOString(), senderKey: groupId, text: `[微信群 ${groupId}] ${who}: ${initialRawText}`, meta: rawMeta,
    }, { deliver: false }).catch(() => undefined);
    const absorbedByPendingMention = this.batcher.hasPending(groupId, msg.senderId);
    if (absorbedByPendingMention) this.batcher.enqueue(msg);
    const selfAccountId = this.policy.getSelfAccount();
    const otherNamesEarly = this.collectOtherGroupMemberNames(groupId, msg.senderId);
    const passiveOnlyEarly = this.isPassiveOnlyGroupSignal(msg, initialParsed.media?.kind, initialParsed.kind, selfAccountId);
    const addressedOtherEarly = isAddressedToOtherParticipant(msg.text, Boolean(msg.isMentionedMe), {
      quotedSender: msg.quotedSender,
      quotedSenderId: msg.quotedSenderId,
      quotedText: msg.quotedText,
      isQuotedMe: msg.isQuotedMe,
      selfId: selfAccountId,
      senderId: msg.senderId,
      otherParticipantNames: otherNamesEarly,
    });
    const beforeDirectMention = msgTs < (this.lastDirectMentionAt.get(`${groupId}::${msg.senderId}`) ?? 0);
    const inCooldownEarly = this.isGroupNonDirectInCooldownOrFlight(groupId, Date.now());
    const queuedEngaged = !passiveOnlyEarly && !beforeDirectMention && !absorbedByPendingMention && !inCooldownEarly
      && Boolean(host && this.proactive.getGroupEngagedState(groupId, new Date(msgTs)))
      && !addressedOtherEarly;
    if (queuedEngaged) this.engagedBatcher.enqueue(msg);
    const prev = this.observeTails.get(groupId) ?? Promise.resolve();
    const persistTask = prev.catch(() => undefined).then(async () => {
      await rawPersisted;
      const parsed = this.events.analyze(msg, undefined, false);
      const autoTranscriptLine = await this.maybeTranscribeVoice(parsed);
      const baseText = parsed.kind === 'voice' && autoTranscriptLine && /^<\??(?:xml|msg)\b/i.test(msg.text.trim())
        ? '[语音消息]'
        : msg.text;
      let effectiveText = this.formatInboundRawTextWithQuote(msg, autoTranscriptLine ? `${baseText}\n${autoTranscriptLine}` : baseText);
      let enrichedMsg: WeChatInboundMessage = { ...msg, text: effectiveText };

      const media = await this.prepareVisual(enrichedMsg).catch(() => null);
      if (media?.caption || media?.ocr_text) {
        const cleanMediaBase = /^<\??(?:xml|msg)\b/i.test(effectiveText.trim())
          ? (parsed.media?.kind === 'emoji' ? '[表情包消息]' : '[图片消息]')
          : effectiveText;
        const visualLines = [
          cleanMediaBase,
          ...this.formatVisualSummaryLines(media.caption, media.ocr_text),
        ];
        effectiveText = visualLines.join('\n');
        enrichedMsg = { ...msg, text: effectiveText };
      }
      const learnedSource = await this.learnSticker(enrichedMsg, media);
      if (!current()) return { enrichedMsg, buf: [], now: new Date(msgTs) };
      sample.text = effectiveText;
      this.socialStore?.recordMemberUtterance(groupId, msg.senderId, msg.senderName, effectiveText, {
        now: msgTs,
        sourceId: learnedSource ?? initialSource,
      });
      const buf = this.groupContextBuffers.get(groupId) ?? [];
      const now = new Date(msgTs);
      const who = msg.senderName ? `${msg.senderName} (${msg.senderId || groupId})` : (msg.senderId || groupId);

      // Persist observed group messages (including voice transcripts) into chat history so later @mentions see them
      if (host && current() && (media || autoTranscriptLine || learnedSource)) {
        const sourceId = learnedSource ?? initialSource ?? this.retainMessageAssets(enrichedMsg);
        await host.pushEvent({
          type: 'wechat.social-message',
          source: this.id,
          origin: 'external',
          ts: now.toISOString(),
          text: `[微信群 ${groupId}] ${who}: ${effectiveText}`,
          senderKey: groupId,
          meta: {
            chatId: groupId,
            senderId: msg.senderId,
            ...(msg.senderName ? { senderName: msg.senderName } : {}),
            domain: 'social-context',
            observed: true,
            observationId,
            rawText: effectiveText,
            ...(media ? { media } : {}),
            ...(parsed.media?.serverId ? { serverId: parsed.media.serverId } : {}),
            ...(parsed.media?.localId ? { localId: parsed.media.localId } : {}),
            ...(parsed.media?.md5 ? { mediaMd5: parsed.media.md5 } : {}),
            ...(parsed.media?.kind ? { mediaKind: parsed.media.kind } : {}),
            ...(sourceId ? { sourceId } : {}),
            ...(msg.msgId ? { msgId: msg.msgId } : {}),
          },
        }, { deliver: false }).catch(() => undefined);
      }
      return { enrichedMsg, buf, now };
    });
    const tail = persistTask.then(() => undefined, () => undefined);
    this.observeTails.set(groupId, tail);
    let result: { enrichedMsg: WeChatInboundMessage; buf: GroupContextSample[]; now: Date };
    try {
      result = await persistTask;
    } finally {
      if (this.observeTails.get(groupId) === tail) this.observeTails.delete(groupId);
    }
    const { enrichedMsg, buf, now } = result;

    // If a pending @mention already absorbed this media, or a newer direct @mention arrived strictly
    // after this observed message started, let that direct turn answer once without duplicating via Engaged.
    if (beforeDirectMention || msgTs < (this.lastDirectMentionAt.get(`${groupId}::${msg.senderId}`) ?? 0) || queuedEngaged || absorbedByPendingMention || (this.lastDirectMentionSeq.get(`${groupId}::${msg.senderId}`) ?? 0) > mySeq) {
      return;
    }

    // Non-self pats and pure emoji/sticker messages are recorded in context/sticker-learning only:
    // never trigger a reply or extend Engaged presence.
    if (passiveOnlyEarly || this.isPassiveOnlyGroupSignal(enrichedMsg, sample.mediaKind, initialParsed.kind, selfAccountId)) {
      return;
    }

    // 1. If group is in Engaged presence, respect Dyad Guard (explicit @other, quoting another human, or vocative call)
    const otherNames = this.collectOtherGroupMemberNames(groupId, enrichedMsg.senderId);
    const knownMemberNames = this.collectOtherGroupMemberNames(groupId);
    const addressedOther = isAddressedToOtherParticipant(enrichedMsg.text, Boolean(enrichedMsg.isMentionedMe), {
      quotedSender: enrichedMsg.quotedSender,
      quotedSenderId: enrichedMsg.quotedSenderId,
      quotedText: enrichedMsg.quotedText,
      isQuotedMe: enrichedMsg.isQuotedMe,
      selfId: selfAccountId,
      senderId: enrichedMsg.senderId,
      otherParticipantNames: otherNames,
    });
    // Pre-gate in-flight / 18s post-send cooldown BEFORE touching Engaged batcher or natural-reply quota:
    // message is already persisted in history/buffer above; drop unmentioned trigger cleanly without delay-queueing.
    if (this.isGroupNonDirectInCooldownOrFlight(groupId, Date.now())) {
      return;
    }
    if (this.host && this.proactive.getGroupEngagedState(groupId, now)) {
      if (addressedOther) {
        return;
      }
      this.engagedBatcher.enqueue(enrichedMsg, false);
      return;
    }

    // 2. Natural unmentioned group reply (Reply Gate + [NO_REPLY]) when enabled
    const wechatCfg = this.opts.readConfig();
    if (wechatCfg.proactive.groupNaturalReplyEnabled && this.host) {
      if (addressedOther) return;
      const threadAnalysis = analyzeGroupThreads(buf, {
        selfId: selfAccountId,
        aliasResolver: (name) => this.socialStore?.resolveSenderByAlias(groupId, name) ?? null,
        knownMemberNames,
      });
      const isPublicMsg = isPublicShareOrGroupQuestion(enrichedMsg.text, sample.mediaKind);
      if (threadAnalysis.activeThread?.isDirectedAwayFromXi && !isPublicMsg) {
        return;
      }
      const ambientMood = this.opts.getAmbientMoodHint?.() ?? null;
      const naturalDecision = this.proactive.evaluateNaturalGroupReply(groupId, enrichedMsg.text, now, {
        energy: ambientMood?.energy,
      });
      if (naturalDecision.allowed) {
        const snapshotTs = buf[buf.length - 1]?.timestamp ?? now.getTime();
        // Calibrated human observation delay: 2-4s for public shares/open questions, 4-6s for nascent dyad observation
        const delayMs = wechatCfg.pacing.humanPacingEnabled
          ? (threadAnalysis.activeThread?.isDyad && !isPublicMsg
            ? (4_000 + Math.floor(Math.random() * 2_000))
            : (2_000 + Math.floor(Math.random() * 2_000)))
          : 0;
        const fireNatural = () => {
          if (!this.host || this.policy.isChatMuted(groupId) || this.proactive.isQuietNow()) return;
          if (this.isGroupNonDirectInCooldownOrFlight(groupId, Date.now())) return;
          const liveBuf = this.groupContextBuffers.get(groupId) ?? [];
          const freshness = checkPreSendFreshness(snapshotTs, liveBuf, { isProactive: false });
          if (freshness.action === 'cancel') return;
          const liveThreads = analyzeGroupThreads(liveBuf, {
            selfId: selfAccountId,
            aliasResolver: (name) => this.socialStore?.resolveSenderByAlias(groupId, name) ?? null,
            knownMemberNames: this.collectOtherGroupMemberNames(groupId),
          });
          if (liveThreads.activeThread?.isDirectedAwayFromXi && !isPublicShareOrGroupQuestion(liveBuf.at(-1)?.text ?? '', liveBuf.at(-1)?.mediaKind)) {
            return;
          }
          const recentSnippet = liveBuf.slice(-6).map((m) => `${m.senderName || m.senderId}: ${m.text}`).join('\n');
          void this.deliverSocial(
            { ...enrichedMsg, text: recentSnippet },
            `[群聊自然旁听 · Reply Gate] 请像真人群友一样读空气：接得上、有趣、有人晒图或大家在聊就自然回复；如果别人在一对一说私事或不需要插话，只返回 [NO_REPLY]。`,
            false,
            true,
            { replyGate: true },
          ).catch(error => this.host?.log.warn('WeChat natural group reply failed', { error: String(error) }));
        };
        if (delayMs <= 0) {
          fireNatural();
        } else {
          const timerKey = `${groupId}:proactive`;
          const prevTimer = this.replyTimers.get(timerKey);
          if (prevTimer) clearTimeout(prevTimer);
          const timer = setTimeout(() => {
            this.replyTimers.delete(timerKey);
            fireNatural();
          }, delayMs);
          timer.unref();
          this.replyTimers.set(timerKey, timer);
        }
      }
      return;
    }

    // 3. Legacy SSE-driven Group Heat Model (Hot / Warm / Cold) when groupNaturalReplyEnabled is false
    const decision = this.proactive.evaluateSseGroupActivity(groupId, buf, now);
    if (decision.allowed && this.host) {
      const snapshotTs = buf[buf.length - 1]?.timestamp ?? now.getTime();
      const delayMs = this.opts.readConfig().pacing.humanPacingEnabled ? (decision.chimeInDelayMs ?? 0) : 0;
      const fire = () => {
        if (!this.host || this.policy.isChatMuted(groupId) || this.proactive.isQuietNow()) return;
        const liveBuf = this.groupContextBuffers.get(groupId) ?? [];
        const freshness = checkPreSendFreshness(snapshotTs, liveBuf, { isProactive: true });
        if (freshness.action === 'cancel') return;
        const recentSnippet = liveBuf.slice(-6).map((m) => `${m.senderName || m.senderId}: ${m.text}`).join('\n');
        void this.deliverSocial({ ...enrichedMsg, text: recentSnippet }, `[主动交流机会 · 热度=${decision.heat ?? 'warm'}] ${decision.reason}`, true, true)
          .catch(error => this.host?.log.warn('WeChat social response failed', { error: String(error) }));
      };
      if (delayMs <= 0) {
        fire();
      } else {
        const timerKey = `${groupId}:proactive`;
        const prev = this.replyTimers.get(timerKey);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          this.replyTimers.delete(timerKey);
          fire();
        }, delayMs);
        timer.unref();
        this.replyTimers.set(timerKey, timer);
      }
    }
  }

  private async deliverEngagedGroupBurst(merged: WeChatInboundMessage, rawCount: number): Promise<void> {
    if (!this.host) return;
    const groupId = (merged.groupId || merged.chatId).trim();
    if (!groupId || this.policy.isChatMuted(groupId)) return;
    // Pre-gate in-flight / 18s post-send cooldown BEFORE touching Engaged turns or natural-reply quota
    if (this.isGroupNonDirectInCooldownOrFlight(groupId, Date.now())) return;
    const now = new Date(merged.timestamp ?? Date.now());
    const liveBuf = this.groupContextBuffers.get(groupId) ?? [];
    const selfAccountId = this.policy.getSelfAccount();
    const otherNames = this.collectOtherGroupMemberNames(groupId, merged.senderId);
    if (isAddressedToOtherParticipant(merged.text, Boolean(merged.isMentionedMe), {
      quotedSender: merged.quotedSender,
      quotedSenderId: merged.quotedSenderId,
      quotedText: merged.quotedText,
      isQuotedMe: merged.isQuotedMe,
      selfId: selfAccountId,
      senderId: merged.senderId,
      otherParticipantNames: otherNames,
    })) {
      return;
    }
    const threadAnalysis = analyzeGroupThreads(liveBuf, {
      selfId: selfAccountId,
      aliasResolver: (name) => this.socialStore?.resolveSenderByAlias(groupId, name) ?? null,
      knownMemberNames: this.collectOtherGroupMemberNames(groupId),
    });
    const activeThread = threadAnalysis.activeThread;
    const isPublicMsg = isPublicShareOrGroupQuestion(merged.text);
    const engagedCheck = this.proactive.checkGroupEngagedFollowUp(groupId, merged.text, now, {
      senderId: merged.senderId,
      isDirectedAwayFromXi: Boolean(activeThread?.isDirectedAwayFromXi && !isPublicMsg),
      threadIncludesXi: activeThread ? activeThread.includesXi : undefined,
    });
    if (!engagedCheck.allowFollowUp) {
      // If downgraded to Reply Gate on a non-dyad thread while groupNaturalReplyEnabled is active,
      // enforce evaluateNaturalGroupReply (150s cooldown + hourly cap + energy modulation) before invoking cognition.
      if (engagedCheck.downgradeToReplyGate && !activeThread?.isDirectedAwayFromXi && this.opts.readConfig().proactive.groupNaturalReplyEnabled) {
        const ambientMood = this.opts.getAmbientMoodHint?.() ?? null;
        const naturalGate = this.proactive.evaluateNaturalGroupReply(groupId, merged.text, now, {
          energy: ambientMood?.energy,
        });
        if (!naturalGate.allowed) return;
        const who = merged.senderName ? `${merged.senderName} (${merged.senderId || groupId})` : (merged.senderId || groupId);
        await this.deliverSocial(
          merged,
          `[群聊旁听降级 · Reply Gate] ${who}: ${merged.text}\n(${engagedCheck.reason} 如不需要插话请只返回 [NO_REPLY])`,
          false,
          true,
          { replyGate: true },
        ).catch(error => this.host?.log.warn('WeChat downgraded engaged turn failed', { error: String(error) }));
      }
      return;
    }

    this.proactive.consumeEngagedFollowUp(groupId, now);
    const who = merged.senderName ? `${merged.senderName} (${merged.senderId || groupId})` : (merged.senderId || groupId);
    const mergeNote = rawCount > 1 ? `\n[短句合并]: 已自动合并对方连续发来的 ${rawCount} 条跟聊消息。` : '';
    await this.deliverSocial(
      merged,
      `[微信群在场跟聊 ${groupId}] ${who}: ${merged.text}${mergeNote}\n[在场状态]: ${engagedCheck.reason}`,
      false,
      true,
    ).catch(error => this.host?.log.warn('WeChat engaged follow-up failed', { error: String(error) }));
  }

  private async deliverInbound(msg: WeChatInboundMessage, rawCount: number): Promise<void> {
    const host = this.host;
    if (!host) return;
    if (this.policy.isChatMuted(msg.chatId)) return;

    const cfg = this.opts.readConfig();
    const revision = this.policy.chatRevision(msg.chatId);
    const senderRole = this.policy.resolveSenderRole(msg.senderId, msg.chatId);
    const canWrite = this.policy.canTriggerLocalWrite(msg);
    if (!msg.isGroup) this.pushGroupSample(msg.chatId, msg, this.events.analyze(msg, undefined, false).media?.kind);
    if (canWrite) this.socialStore?.recordInteraction(msg.chatId, msg.senderId, msg.senderName, { isDirectOrMention: true });
    const parsed = this.events.analyze(msg);
    const pacing = computePacingDecision(msg, parsed, senderRole, cfg.pacing);

    // Attempt automatic inbound voice transcription when enabled and serverId is available
    const turnMessages = msg.turnMessages ?? [msg];
    const transcripts = await Promise.all(turnMessages.map(m => this.maybeTranscribeVoice(this.events.analyze(m, undefined, false))));
    const autoTranscriptLine = transcripts.filter(Boolean).join('\n');
    const visualPairs = await Promise.all(turnMessages.map(async (m) => ({
      msg: m,
      visual: await this.prepareVisual(m).catch(() => null),
    })));
    const visuals = visualPairs.map((p) => p.visual).filter((v): v is NonNullable<typeof v> => v !== null);
    // Continuous sticker learning for owner private chat (non-blocking, scoped to owner chatId)
    if (canWrite) {
      for (const pair of visualPairs) {
        if (pair.visual && this.events.analyze(pair.msg, undefined, false).media?.kind === 'emoji') {
          void this.learnSticker(pair.msg, pair.visual).catch(() => null);
        }
      }
    }
    const intentMode = classifyWeChatIntent(msg.text, visuals.length > 0 || turnMessages.some(m => [3, 47].includes(Number(m.msgType))));
    const ownerStickers = (canWrite && intentMode !== 'serious' && this.stickerVault)
      ? this.stickerVault.recallForIntent(msg.text, msg.chatId, {
          limit: 2,
          intentMode,
          familiarity: 'close',
          sourceVisible: this.opts.socialSourceVisible,
        })
      : [];
    const ownerStickerHint = ownerStickers.length > 0
      ? `[可用表情包候选（气氛轻松合适时可用 wechat_send 的 image_path 选发最多1张，纯文字够自然就不用硬发）]: ${ownerStickers
          .map((s) => `${s.id}[${s.emotion_tags.slice(0, 3).join('/')}]${s.ocr_text ? `「${s.ocr_text.slice(0, 14)}」` : ''} path=${s.file_path}`)
          .join(' | ')}`
      : null;
    const who = msg.senderName ? `${msg.senderName} (${msg.senderId || msg.chatId})` : (msg.senderId || msg.chatId);
    const roleTag = canWrite
      ? '[身份: 主人私聊(owner) — 允许在授权工作区内执行日程/笔记/生图等本地写入任务]'
      : '[身份: 外部人员/群聊(external) — 严禁触发任何本地文件写入、命令执行或社媒外发，且严禁泄露主人私密生活习惯]';
    const scope = msg.isGroup
      ? `[微信群 ${msg.chatId}${msg.isMentionedMe ? ' @你' : parsed.kind === 'quote' ? ' 引用你' : ''}] ${who}`
      : `[微信私聊 ${msg.chatId}] ${who}`;

    const hasVisualText = visuals.some((v) => Boolean(v.caption || v.ocr_text));
    const mediaLabel = parsed.media?.kind === 'emoji' ? '[表情包消息]' : '[图片消息]';
    const displayMsgText = hasVisualText && /^<\??(?:xml|msg)\b/i.test(msg.text.trim())
      ? mediaLabel
      : (hasVisualText
        ? msg.text.replace(/<\??(?:xml|msg)\b[\s\S]*?<\/msg>/gi, mediaLabel)
        : msg.text);

    const lines = [
      `${scope}: ${displayMsgText}`,
      ...visuals.flatMap(v => {
        const out: string[] = [];
        if (v.caption) out.push(`[图片画面]: ${v.caption}`);
        if (v.ocr_text) out.push(`[图片自动识别文字]: ${v.ocr_text}`);
        if (out.length === 0) out.push(`[图片引用]: ${v.server_id}`);
        return out;
      }),
      roleTag,
      ...(canWrite
        ? [`[回复通道锁定]: 本条消息来自微信(${msg.chatId})。请必须通过 wechat_send(chat_id="${msg.chatId}") 在微信内回复，不要调用 pet_say/pet_ask 在桌面冒泡或语音播报（除非主人本条消息明确要求去桌面说）；发完 wechat_send 后直接静默调用 end_turn，不要额外输出助手总结正文。`]
        : []),
      `[Intent: ${intentMode}] ${WECHAT_INTENT_GUIDANCE[intentMode]}`,
      ...(canWrite ? [buildWeChatOwnerStyleHint(this.opts.readConfig().bannedPhrases, this.styleExemplars?.recall(displayMsgText, intentMode, 3) ?? null, this.styleFeedback?.snapshot() ?? null, null, this.opts.getInteractionToneNotes?.() ?? [])] : []),
      ...(ownerStickerHint ? [ownerStickerHint] : []),
      ...(rawCount > 1 ? [`[短句合并]: 已自动合并对方连续发来的 ${rawCount} 条短消息。`] : []),
      ...(parsed.annotation ? [parsed.annotation] : []),
      ...(autoTranscriptLine ? [autoTranscriptLine] : []),
      ...(pacing.shouldKeepBriefOrSilent
        ? ['[自然收尾提示]: 对方已发出道别/结束信号，请极简收尾或直接静默，切勿硬抛新问题。']
        : []),
    ];

    const dispatch = () => {
      if (this.host !== host || revision !== this.policy.chatRevision(msg.chatId)
        || !this.policy.shouldProcessInbound(msg)) return;
      if (!canWrite) {
        void this.deliverSocial({ ...msg, text: [msg.text, autoTranscriptLine].filter(Boolean).join('\n') }, lines.join('\n')).catch(error =>
          host.log.warn('WeChat social response failed', { error: String(error) }));
        return;
      }
      this.reactiveChats.set(msg.chatId, {
        until: Date.now() + 10 * 60_000,
        revision,
        msgId: msg.msgId,
        lastText: msg.text,
        intentMode,
      });
      const ownerReviewAnnotation = this.opts.onOwnerMessage?.({
        chatId: msg.chatId,
        senderId: msg.senderId,
        text: msg.text,
      });
      if (ownerReviewAnnotation) {
        lines.push(ownerReviewAnnotation);
      }
      void host.pushEvent({
      type: 'wechat.message',
      source: this.id,
      origin: 'external',
      dependencyOrigin: 'user-input',
      ts: new Date(msg.timestamp ?? Date.now()).toISOString(),
      text: lines.join('\n'),
      senderKey: msg.chatId,
      meta: {
        chatId: msg.chatId,
        senderId: msg.senderId,
        senderRole,
        canTriggerLocalWrite: canWrite,
        isGroup: msg.isGroup,
        isMentionedMe: msg.isMentionedMe,
        eventKind: parsed.kind,
        intentMode,
        media: visuals,
        urgency: pacing.urgency,
        pacingDelayMs: pacing.delayMs,
        shouldKeepBriefOrSilent: pacing.shouldKeepBriefOrSilent,
        mergedCount: rawCount,
        ...(msg.msgId ? { msgId: msg.msgId } : {}),
        ...(msg.serverId ? { serverId: msg.serverId } : {}),
      },
    }, { trigger: 'debounce' }).catch(() => undefined);
    };
    const timerKey = `${msg.chatId}:${msg.senderId}:${msg.msgId ?? randomUUID()}`;
    const previous = this.replyTimers.get(timerKey);
    if (previous) clearTimeout(previous);
    if (pacing.delayMs === 0) dispatch();
    else {
      const timer = setTimeout(() => {
        this.replyTimers.delete(timerKey);
        dispatch();
      }, pacing.delayMs);
      timer.unref();
      this.replyTimers.set(timerKey, timer);
    }

  }

  private cancelPendingChat(chatId: string): void {
    this.batcher.clearChat(chatId);
    this.engagedBatcher.clearChat(chatId);
    this.pendingSocialTurns.delete(chatId);
    this.reactiveChats.delete(chatId);
    this.proactive.exitGroupEngaged(chatId);
    for (const [key, timer] of this.replyTimers) {
      if (key.startsWith(`${chatId}:`)) { clearTimeout(timer); this.replyTimers.delete(key); }
    }
  }

  private async waitObserveBounded(chatId: string, current: () => boolean, maxWaitMs = 8_000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (this.observeTails.has(chatId) && current()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const pendingObserve = this.observeTails.get(chatId);
      if (!pendingObserve) break;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timedOut = await Promise.race([
        pendingObserve.then(() => false, () => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), remaining);
          timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (timedOut || !current()) break;
      if (this.observeTails.get(chatId) === pendingObserve) break;
    }
  }

  private async deliverSocial(
    msg: WeChatInboundMessage,
    text: string,
    proactive = false,
    alreadyLogged = false,
    opts: { replyGate?: boolean } = {},
  ): Promise<void> {
    const host = this.host;
    if (!host) return;
    const chatId = msg.chatId;
    const revision = this.policy.chatRevision(chatId);
    const current = () => this.host === host && this.opts.readConfig().enabled
      && revision === this.policy.chatRevision(chatId) && !this.policy.isChatMuted(chatId);

    const isGroupTarget = msg.isGroup || chatId.endsWith('@chatroom');
    const isDirectTrigger = !isGroupTarget || this.policy.isDirectWakeup(msg);
    const inFlight = this.activeSocialChats.has(chatId);
    const inNonDirectCooldown = !inFlight && !isDirectTrigger && this.isGroupNonDirectInCooldownOrFlight(chatId, Date.now());

    // Fallback safety net: if a social turn is ALREADY in flight or within the 18s post-send cooldown for a group,
    // persist the message so ZERO history is lost, then DROP non-direct triggers outright (never delay-queue them);
    // only explicit @mention / quote / pat direct wakeups enter `pendingSocialTurns`.
    if (inFlight || inNonDirectCooldown) {
      if (!current()) return;
      if (!alreadyLogged) {
        const visual = await this.prepareVisual(msg).catch(() => null);
        const learnedSource = await this.learnSticker(msg, visual);
        if (!current()) return;
        const visualSuffix = [
          ...(visual?.caption ? [`[图片画面]: ${visual.caption.slice(0, 300)}`] : []),
          ...(visual?.ocr_text ? [`[图片自动识别文字]: ${visual.ocr_text.slice(0, 600)}`] : []),
        ].join('\n');
        const hasVisualText = Boolean(visualSuffix);
        const cleanText = hasVisualText ? text.replace(/<\??(?:xml|msg)\b[\s\S]*<\/msg>/i, '[图片消息]') : text;
        const cleanRawText = hasVisualText ? msg.text.replace(/<\??(?:xml|msg)\b[\s\S]*<\/msg>/i, '[图片消息]') : msg.text;
        const loggedText = visualSuffix ? `${cleanText}\n${visualSuffix}` : cleanText;
        const loggedRawText = this.formatInboundRawTextWithQuote(msg, visualSuffix ? `${cleanRawText}\n${visualSuffix}` : cleanRawText);
        const sourceId = learnedSource ?? this.retainMessageAssets({ ...msg, text: loggedRawText });
        await host.pushEvent({
          type: 'wechat.social-message', source: this.id, origin: 'external',
          ts: new Date().toISOString(), text: loggedText, senderKey: chatId,
          meta: {
            chatId, senderId: msg.senderId, ...(msg.senderName ? { senderName: msg.senderName } : {}),
            domain: 'social-context', rawText: loggedRawText,
            ...(visual ? { media: visual } : {}),
            ...(sourceId ? { sourceId } : {}),
            ...(msg.msgId ? { msgId: msg.msgId } : {}),
          },
        }, { deliver: false });
      }
      if (!current() || !isDirectTrigger) return;
      const existingPending = this.pendingSocialTurns.get(chatId);
      // Never let a lower-priority proactive chime-in overwrite a pending human-initiated reply
      if (!proactive || !existingPending || existingPending.proactive) {
        const activeStart = this.activeSocialTurnStartedAt.get(chatId) ?? 0;
        const arrivedBeforeActive = (msg.timestamp ?? Date.now()) <= activeStart + 2_000;
        this.pendingSocialTurns.set(chatId, {
          msg, text, proactive, alreadyLogged: true,
          replyGate: opts.replyGate || arrivedBeforeActive,
          enqueuedAt: Date.now(),
        });
      }
      await (this.socialTails.get(chatId) ?? Promise.resolve()).catch(() => undefined);
      return;
    }

    const executeOneTurn = async (turn: { msg: WeChatInboundMessage; text: string; proactive: boolean; alreadyLogged: boolean; replyGate?: boolean }): Promise<void> => {
      const { msg: turnMsg, text: turnText, proactive: turnProactive, alreadyLogged: turnAlreadyLogged, replyGate: turnReplyGate } = turn;
      if (!current()) return;
      // Bounded wait for in-flight observed media (OCR / voice transcription) so slow image floods cannot stall forever
      await this.waitObserveBounded(turnMsg.chatId, current, 8_000);
      if (!current()) return;
      const turnVisuals = (await Promise.all((turnMsg.turnMessages ?? [turnMsg]).map(m => this.prepareVisual(m).catch(() => null)))).filter(v => v !== null);
      const visual = turnVisuals.at(-1) ?? null;
      const learnedSource = !turnAlreadyLogged ? await this.learnSticker(turnMsg, visual) : null;
      if (!current()) return;
      if (!turnAlreadyLogged) {
        const visualSuffix = [
          ...(visual?.caption ? [`[图片画面]: ${visual.caption.slice(0, 300)}`] : []),
          ...(visual?.ocr_text ? [`[图片自动识别文字]: ${visual.ocr_text.slice(0, 600)}`] : []),
        ].join('\n');
        const hasVisualText = Boolean(visualSuffix);
        const cleanText = hasVisualText
          ? turnText.replace(/<\??(?:xml|msg)\b[\s\S]*<\/msg>/i, '[图片消息]')
          : turnText;
        const cleanRawText = hasVisualText
          ? turnMsg.text.replace(/<\??(?:xml|msg)\b[\s\S]*<\/msg>/i, '[图片消息]')
          : turnMsg.text;
        const loggedText = visualSuffix ? `${cleanText}\n${visualSuffix}` : cleanText;
        const loggedRawText = this.formatInboundRawTextWithQuote(turnMsg, visualSuffix ? `${cleanRawText}\n${visualSuffix}` : cleanRawText);
        const sourceId = learnedSource ?? this.retainMessageAssets({ ...turnMsg, text: loggedRawText });
        this.socialStore?.recordMemberUtterance(turnMsg.chatId, turnMsg.senderId, turnMsg.senderName, loggedRawText, {
          now: turnMsg.timestamp ?? Date.now(),
          sourceId,
        });
        await host.pushEvent({ type: 'wechat.social-message', source: this.id, origin: 'external',
          ts: new Date().toISOString(), text: loggedText, senderKey: turnMsg.chatId,
          meta: { chatId: turnMsg.chatId, senderId: turnMsg.senderId, ...(turnMsg.senderName ? { senderName: turnMsg.senderName } : {}), domain: 'social-context', rawText: loggedRawText,
            ...(visual ? { media: visual } : {}),
            ...(sourceId ? { sourceId } : {}),
            ...(turnMsg.msgId ? { msgId: turnMsg.msgId } : {}) } }, { deliver: false });
      }
      if (!host.cognition) { host.log.warn('Isolated WeChat cognition unavailable'); return; }
      const observedEvents = host.store.range({ source: this.id, senderKey: turnMsg.chatId, limit: 80 })
        .filter(event => event.type === 'wechat.social-message' || event.type === 'wechat.social-reply');
      const rawEvents = [...new Map(observedEvents.map(event => [event.meta?.observationId ?? `cursor:${event.cursor}`, event])).values()]
        .filter(event => !event.meta?.sourceId || this.opts.socialSourceVisible?.(String(event.meta.sourceId)) !== false)
        .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.cursor - b.cursor);

      // Hydrate or backfill up to 4 recent un-decoded images/emojis in the active window (<=5m)
      // using fast single-shot probes (`maxRetries: 0`), a 75s negative failure cache, and a 5.5s
      // total batch timeout budget so broken images never stall Stage 1 latency.
      const recentCutoffMs = Date.now() - 5 * 60_000;
      const nowBackfillMs = Date.now();
      const backfillCandidates: WeChatInboundMessage[] = [];
      const seenBackfillServerIds = new Set<string>();
      for (let i = rawEvents.length - 1; i >= 0 && backfillCandidates.length < 4; i -= 1) {
        const ev = rawEvents[i]!;
        if (ev.type !== 'wechat.social-message') continue;
        const evTs = Number.isFinite(Date.parse(ev.ts)) ? Date.parse(ev.ts) : 0;
        if (evTs < recentCutoffMs) break;
        const rawTxt = String(ev.meta?.rawText ?? ev.text);
        if (rawTxt.includes('[图片自动识别文字]') || rawTxt.includes('[图片画面]')) continue;
        const isRawMediaXml = /<(?:img|emoji)\b/i.test(rawTxt) || ev.meta?.mediaKind === 'image' || ev.meta?.mediaKind === 'emoji';
        if (!isRawMediaXml) continue;
        const evServerId = String((ev.meta?.media as { server_id?: string } | undefined)?.server_id ?? ev.meta?.serverId ?? ev.meta?.msgId ?? '').trim();
        const cacheKey = evServerId ? this.visualKey(turnMsg.chatId, evServerId) : '';
        if (!evServerId || seenBackfillServerIds.has(evServerId) || this.visualCache.has(cacheKey)) continue;
        if ((this.failedVisualCooldown.get(cacheKey) ?? 0) > nowBackfillMs) continue;
        seenBackfillServerIds.add(evServerId);
        const evKind = (/<emoji\b/i.test(rawTxt) || ev.meta?.mediaKind === 'emoji') ? 'emoji' : 'image';
        backfillCandidates.push({
          chatId: turnMsg.chatId,
          senderId: String(ev.meta?.senderId ?? 'participant'),
          ...(typeof ev.meta?.senderName === 'string' ? { senderName: ev.meta.senderName } : {}),
          isGroup: turnMsg.isGroup,
          isMentionedMe: false,
          fromSelf: false,
          text: rawTxt,
          msgId: evServerId,
          serverId: evServerId,
          ...(typeof ev.meta?.localId === 'string' ? { localId: ev.meta.localId } : {}),
          ...(typeof ev.meta?.mediaMd5 === 'string' ? { mediaMd5: ev.meta.mediaMd5 } : {}),
          msgType: evKind === 'emoji' ? 47 : 3,
          timestamp: evTs,
        });
      }
      if (backfillCandidates.length > 0) {
        let backfillTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all(
              backfillCandidates
                .reverse()
                .map((candidate) => this.prepareVisual(candidate, { maxRetries: 0, isBackfill: true }).catch(() => null)),
            ),
            new Promise<void>((resolve) => {
              backfillTimer = setTimeout(() => {
                host.log.warn('WeChat multi-image backfill reached 5.5s budget; proceeding to Stage 1', {
                  chatId: turnMsg.chatId,
                  candidateCount: backfillCandidates.length,
                });
                resolve();
              }, 5_500);
              backfillTimer.unref();
            }),
          ]);
        } finally {
          if (backfillTimer) clearTimeout(backfillTimer);
        }
      }
      const hydratedMediaByServerId = new Map<string, { server_id: string; local_id?: string; md5?: string; ocr_text?: string; caption?: string }>();
      const recalledForChat = this.recalledMsgIdsByChat.get(turnMsg.chatId);
      const contextInputs: WeChatContextMessage[] = rawEvents.map((event) => {
        const isSelfReply = event.type === 'wechat.social-reply';
        const senderName = isSelfReply
          ? '曦'
          : (typeof event.meta?.senderName === 'string' && event.meta.senderName.trim() ? event.meta.senderName.trim() : undefined);
        const evMsgId = String(event.meta?.msgId ?? event.meta?.serverId ?? '').trim();
        if (!isSelfReply && evMsgId && recalledForChat?.has(evMsgId)) {
          const actor = recalledForChat.get(evMsgId) || senderName || '某人';
          return {
            senderId: String(event.meta?.senderId ?? 'participant'),
            ...(senderName ? { senderName } : {}),
            text: `[${actor}撤回了一条消息]`,
            timestamp: Number.isFinite(Date.parse(event.ts)) ? Date.parse(event.ts) : Date.now(),
            msgId: evMsgId,
          };
        }
        let entryText = String(event.meta?.rawText ?? event.text).slice(0, 2600);
        if (!isSelfReply) {
          const evServerId = String((event.meta?.media as { server_id?: string } | undefined)?.server_id ?? event.meta?.serverId ?? event.meta?.msgId ?? '').trim();
          const cachedVis = evServerId ? this.visualCache.get(this.visualKey(turnMsg.chatId, evServerId)) : undefined;
          if (cachedVis && evServerId) {
            hydratedMediaByServerId.set(evServerId, {
              server_id: evServerId,
              ...(typeof event.meta?.localId === 'string' ? { local_id: event.meta.localId } : {}),
              ...(typeof event.meta?.mediaMd5 === 'string' ? { md5: event.meta.mediaMd5 } : {}),
              ...(cachedVis.ocrText ? { ocr_text: cachedVis.ocrText } : {}),
              ...(cachedVis.caption ? { caption: cachedVis.caption } : {}),
            });
            if ((cachedVis.caption || cachedVis.ocrText) && !entryText.includes('[图片画面]') && !entryText.includes('[图片自动识别文字]')) {
              const label = /<emoji\b/i.test(entryText) || event.meta?.mediaKind === 'emoji' ? '[表情包消息]' : '[图片消息]';
              const cleanBase = /^<\??(?:xml|msg)\b/i.test(entryText.trim()) ? label : entryText.replace(/<\??(?:xml|msg)\b[\s\S]*<\/msg>/i, label);
              const lines = [
                cleanBase,
                ...this.formatVisualSummaryLines(cachedVis.caption, cachedVis.ocrText),
              ];
              entryText = lines.join('\n');
            }
          }
        }
        entryText = stripRawWeChatXmlForContext(entryText);
        return {
          senderId: isSelfReply ? '__xi_self__' : String(event.meta?.senderId ?? 'participant'),
          ...(senderName ? { senderName } : {}),
          text: entryText,
          timestamp: Number.isFinite(Date.parse(event.ts)) ? Date.parse(event.ts) : Date.now(),
          ...(event.meta?.msgId ? { msgId: String(event.meta.msgId) } : {}),
        };
      });
      const segmented = segmentWeChatContext(contextInputs, Date.now(), { timezone: this.opts.timezone?.() });
      const activeTimes = new Set(segmented.activeMessages.map(message => message.timestamp));
      const quotedMedia: Array<{ server_id: string; local_id?: string; md5?: string; ocr_text?: string; caption?: string }> = [];
      for (const tm of (turnMsg.turnMessages ?? [turnMsg])) {
        const quotedSvr = tm.quotedServerId?.trim();
        if (quotedSvr) {
          const fromHydrated = hydratedMediaByServerId.get(quotedSvr);
          if (fromHydrated) {
            quotedMedia.push(fromHydrated);
            continue;
          }
          const matchedEvent = [...rawEvents].reverse().find((event) => {
            if (event.type !== 'wechat.social-message') return false;
            const direct = event.meta?.media as { server_id?: string } | undefined;
            const evSvr = String(direct?.server_id ?? event.meta?.serverId ?? event.meta?.msgId ?? '').trim();
            return evSvr === quotedSvr;
          });
          if (matchedEvent) {
            const direct = matchedEvent.meta?.media as { server_id?: string; local_id?: string; md5?: string; ocr_text?: string; caption?: string } | undefined;
            const evSvr = String(direct?.server_id ?? matchedEvent.meta?.serverId ?? matchedEvent.meta?.msgId ?? '').trim();
            if (evSvr && (direct?.server_id || matchedEvent.meta?.mediaKind === 'image' || matchedEvent.meta?.mediaKind === 'emoji')) {
              quotedMedia.push({ ...(direct ?? {}), server_id: evSvr });
            }
          }
          continue;
        }
        const qt = tm.quotedText?.trim() ?? '';
        if (/^\[(?:图片|表情包)/.test(qt)) {
          const senderHint = tm.quotedSenderId?.trim() || tm.quotedSender?.trim() || '';
          const matchedEvent = [...rawEvents].reverse().find((event) => {
            if (event.type !== 'wechat.social-message' || !activeTimes.has(Date.parse(event.ts))) return false;
            const direct = event.meta?.media as { server_id?: string } | undefined;
            const evSvr = String(direct?.server_id ?? event.meta?.serverId ?? event.meta?.msgId ?? '').trim();
            const isMediaEvent = Boolean(direct?.server_id) || event.meta?.mediaKind === 'image' || event.meta?.mediaKind === 'emoji'
              || /\[图片画面\]:|\[图片自动识别文字\]:|<(?:img|emoji)\b/i.test(String(event.meta?.rawText ?? event.text));
            if (!evSvr || !isMediaEvent) return false;
            if (!senderHint) return true;
            return event.meta?.senderId === senderHint || event.meta?.senderName === senderHint;
          });
          if (matchedEvent) {
            const direct = matchedEvent.meta?.media as { server_id?: string; local_id?: string; md5?: string; ocr_text?: string; caption?: string } | undefined;
            const evSvr = String(direct?.server_id ?? matchedEvent.meta?.serverId ?? matchedEvent.meta?.msgId ?? '').trim();
            const ref = (evSvr ? hydratedMediaByServerId.get(evSvr) : undefined) ?? (evSvr ? { ...(direct ?? {}), server_id: evSvr } : undefined);
            if (ref) quotedMedia.push(ref);
          }
        }
      }
      const mediaRefs = [...new Map([...quotedMedia, ...turnVisuals].map(ref => [ref.server_id, ref])).values()].slice(-4);
      // Record Social Graph interaction & persist any extracted future commitments (cross-day follow-ups)
      const senderToneHint = (this.socialStore && turnMsg.senderId)
        ? (() => {
            this.socialStore.recordInteraction(turnMsg.chatId, turnMsg.senderId, turnMsg.senderName, {
              isDirectOrMention: this.policy.isDirectWakeup(turnMsg) || !turnMsg.isGroup,
              now: turnMsg.timestamp ?? Date.now(),
            });
            return this.socialStore.buildToneHint(turnMsg.chatId, turnMsg.senderId);
          })()
        : null;
      const presenceHint = this.opts.getPresenceHint?.() ?? null;
      const intentText = /^\s*@(?:曦|小曦|xi)\s*$/i.test(turnMsg.text)
        ? segmented.activeMessages.filter(m => m.senderId === turnMsg.senderId && m.timestamp >= (turnMsg.timestamp ?? Date.now()) - 30_000).slice(-5).map(m => m.text).join('\n')
        : turnMsg.text;
      const intentMode = classifyWeChatIntent(intentText, mediaRefs.length > 0);
      const familiarity = this.socialStore?.getProfile(turnMsg.chatId, turnMsg.senderId)?.tier ?? 'stranger';
      const stickerCandidates = this.stickerVault
        ? this.stickerVault.recallForIntent(turnMsg.text, turnMsg.chatId, { limit: 3, intentMode, familiarity, sourceVisible: this.opts.socialSourceVisible }).map((s) => ({
            id: s.id,
            emotion_tags: s.emotion_tags,
            ocr_text: s.ocr_text,
            usage_rule: s.usage_rule,
          }))
        : [];
      const ownerIdSet = new Set(this.policy.snapshot().ownerIds);
      const history = segmented.activeMessages.map((m) => {
        const isOwnerParticipant = m.senderId !== '__xi_self__' && ownerIdSet.has(m.senderId);
        const displaySender = m.senderId === '__xi_self__'
          ? undefined
          : (isOwnerParticipant
            ? `${m.senderName || '创建者'}(开发者/创建者,群内勿喊哥或主人)`
            : m.senderName);
        return {
          role: m.senderId === '__xi_self__' ? 'assistant' : 'participant',
          ...(displaySender ? { sender: displaySender } : {}),
          text: m.text,
        };
      }).slice(-20);
      if ((visual?.caption || visual?.ocr_text) && !history.some((m) => m.text.includes('[图片画面]') || m.text.includes('[图片自动识别文字]'))) {
        const visParts = [
          '[图片消息]',
          ...(visual.caption ? [`[图片画面]: ${visual.caption.slice(0, 300)}`] : []),
          ...(visual.ocr_text ? [`[图片自动识别文字]: ${visual.ocr_text.slice(0, 800)}`] : []),
        ];
        history.push({ role: 'participant', ...(turnMsg.senderName ? { sender: turnMsg.senderName } : {}), text: visParts.join('\n') });
      }
      const snapshotTs = (this.groupContextBuffers.get(turnMsg.chatId) ?? []).slice(-1)[0]?.timestamp ?? (turnMsg.timestamp ?? Date.now());
      const currentTime = new Date();
      const timezone = this.opts.timezone?.() || Intl.DateTimeFormat().resolvedOptions().timeZone;
      const wechatCfg = this.opts.readConfig();
      const recalledExemplars = this.styleExemplars?.recall(intentText || turnMsg.text, intentMode, 5) ?? null;
      const styleFeedback = this.styleFeedback?.snapshot() ?? null;
      const mergedExtraBanned = [...(wechatCfg.bannedPhrases ?? []), ...(styleFeedback?.bannedPhrases ?? [])];
      const selfAccountId = this.policy.getSelfAccount();
      const threadAnalysis = (turnMsg.isGroup || turnMsg.chatId.endsWith('@chatroom'))
        ? analyzeGroupThreads(segmented.activeMessages, {
            selfId: selfAccountId,
            aliasResolver: (name) => this.socialStore?.resolveSenderByAlias(turnMsg.chatId, name) ?? null,
            knownMemberNames: this.collectOtherGroupMemberNames(turnMsg.chatId),
          })
        : null;
      const activeSpeakerIds = [...new Set([
        ...[...segmented.activeMessages].reverse().map((m) => m.senderId),
        turnMsg.senderId,
      ].filter((id) => id && id !== '__xi_self__'))].slice(0, 4);
      const memberMemories = this.socialStore?.formatMemberMemoriesForPrompt(
        turnMsg.chatId,
        activeSpeakerIds,
        Date.now(),
        this.opts.socialSourceVisible,
      ) ?? null;
      const groupTaskCfg = wechatCfg.groupTasks ?? DEFAULT_WECHAT_GROUP_TASK_CONFIG;
      const isGroupChat = turnMsg.isGroup || turnMsg.chatId.endsWith('@chatroom');
      const groupTaskEligible = Boolean(
        isGroupChat
        && !turnProactive
        && !turnReplyGate
        && groupTaskCfg.enabled
        && (!groupTaskCfg.requireExplicitMention || turnMsg.isMentionedMe)
        && this.opts.groupTaskExecutor,
      );
      const todayKey = formatLocalDateKey(Date.now(), timezone);
      const groupImageUsage = groupTaskEligible
        ? (this.socialStore?.getGroupTaskUsage(turnMsg.chatId, turnMsg.senderId, todayKey, 'generate_image') ?? { usedCount: 0, lastUsedAt: 0 })
        : { usedCount: 0, lastUsedAt: 0 };
      const groupCapabilities = groupTaskEligible
        ? {
            webSearch: groupTaskCfg.webSearchEnabled,
            webImageGen: groupTaskCfg.webImageGenEnabled,
            remainingImageQuota: Math.max(0, groupTaskCfg.dailyImageQuotaPerUser - groupImageUsage.usedCount),
            dailyImageLimit: groupTaskCfg.dailyImageQuotaPerUser,
            imageBusy: this.groupImageJobActive || Boolean(this.opts.groupTaskExecutor?.isBusy?.()),
          }
        : null;
      if ((turnMsg.isGroup || turnMsg.chatId.endsWith('@chatroom')) && !this.policy.isDirectWakeup(turnMsg) && this.isLatestGroupMessageFromSelf(turnMsg.chatId)) {
        host.log.info('Suppressed consecutive non-@ group reply while Xi already holds the latest turn', {
          chatId: turnMsg.chatId,
          proactive: turnProactive,
          replyGate: Boolean(turnReplyGate),
        });
        return;
      }
      const readyMemes = this.opts.getReadyMemes?.(3) ?? [];
      const ambientMoodRaw = this.opts.getAmbientMoodHint?.() ?? null;
      const ambientMood = ambientMoodRaw
        ? { expression: ambientMoodRaw.expression, mood: ambientMoodRaw.mood, intensity: ambientMoodRaw.intensity, energy: ambientMoodRaw.energy }
        : null;
      const publicSelfCard = this.opts.getPublicSelfCard?.() ?? null;
      const isDirectWakeup = !isGroupChat || this.policy.isDirectWakeup(turnMsg);
      const engagedFollowUp = Boolean(isGroupChat && !isDirectWakeup && !turnProactive && !turnReplyGate);
      const contentDensity: WeChatContentDensity = classifyWeChatContentDensity({
        turnText: intentText,
        mediaCount: mediaRefs.length,
        historyTexts: segmented.activeMessages.slice(-4).map((m) => m.text),
      });
      const briefPayload = {
        chatId: turnMsg.chatId,
        currentTime: { iso: currentTime.toISOString(), timezone, local: currentTime.toLocaleString('sv-SE', { timeZone: timezone }) },
        activeDialogue: isDirectWakeup,
        directWakeup: isDirectWakeup,
        ...(engagedFollowUp ? { engagedFollowUp: true } : {}),
        ...(turnReplyGate ? { replyGate: true } : {}),
        intentMode,
        intentGuidance: WECHAT_INTENT_GUIDANCE[intentMode],
        contentDensity,
        recommendedLengthMode: (contentDensity === 'high' ? 'clear' : 'short') as WeChatLengthMode,
        ...(ambientMood ? { ambientMood } : {}),
        ...(publicSelfCard ? { publicSelfCard } : {}),
        media: mediaRefs,
        ...(wechatCfg.isolatedRawImageInputEnabled ? { rawImageInputEnabled: true } : {}),
        ...(segmented.backgroundSummary ? { background: segmented.backgroundSummary } : {}),
        ...(segmented.lateReplyGuidance ? { lateReplyGuidance: segmented.lateReplyGuidance } : {}),
        ...(senderToneHint ? { relationshipTone: senderToneHint } : {}),
        ...(memberMemories ? { memberMemories } : {}),
        ...(threadAnalysis?.summaryForPrompt ? { conversationThreads: threadAnalysis.summaryForPrompt } : {}),
        ...(presenceHint ? { presence: presenceHint } : {}),
        ...(groupCapabilities ? { groupCapabilities } : {}),
        ...(stickerCandidates.length > 0 ? { stickerCandidates } : {}),
        ...(readyMemes.length > 0 ? { readyMemes } : {}),
        ...(mergedExtraBanned.length ? { bannedPhrases: mergedExtraBanned } : {}),
        ...(recalledExemplars ? { styleExemplars: recalledExemplars } : {}),
        ...(styleFeedback ? { styleFeedback } : {}),
        ...(wechatCfg.styleRewriteMode !== 'off' && wechatCfg.localStyleModelUrl ? { localStyleModel: { baseUrl: wechatCfg.localStyleModelUrl, model: wechatCfg.localStyleModelName || 'local-wechat-lora', mode: wechatCfg.styleRewriteMode, ...(wechatCfg.styleRewriteAuditLog ? { auditLog: true } : {}) } } : {}),
        openLoops: turnProactive ? this.socialStore?.listOpenLoops(turnMsg.chatId, Date.now(), this.opts.socialSourceVisible) ?? [] : [],
        history,
      };
      host.log.info('WeChat isolated turn prepared', { chatId: turnMsg.chatId, intentMode, mergedCount: turnMsg.turnMessages?.length ?? 1, mediaCount: mediaRefs.length, historyCount: history.length, stickerCandidateCount: stickerCandidates.length, openLoopCount: briefPayload.openLoops.length, groupTaskEligible });
      const answer = await host.cognition.request({
        brief: JSON.stringify(briefPayload),
        tools: (wechatCfg.isolatedRawImageInputEnabled && mediaRefs.length) ? ['wechat_get_image'] : [],
      });
      if (!current()) return;
      if ('error' in answer) {
        host.log.warn('WeChat isolated cognition returned error', { chatId: turnMsg.chatId, error: answer.error });
        return;
      }
      if (!answer.text.trim()) {
        host.log.info('WeChat isolated cognition chose silence', { chatId: turnMsg.chatId, isMentionedMe: turnMsg.isMentionedMe, proactive: turnProactive });
        return;
      }
      if (turnProactive && this.proactive.isQuietNow()) return;

      const parsedGroupTask = parseWeChatGroupTaskAction(answer.text);
      if (parsedGroupTask) {
        if (!groupTaskEligible) {
          host.log.warn('Blocked unauthorized WeChat group task action outside explicit @mention gate', {
            chatId: turnMsg.chatId,
            action: parsedGroupTask.action,
            isGroup: isGroupChat,
            isMentionedMe: turnMsg.isMentionedMe,
          });
          return;
        }
        await this.handleGroupTaskAction({
          host,
          msg: turnMsg,
          action: parsedGroupTask,
          cfg: groupTaskCfg,
          timezone,
          todayKey,
          extraBanned: mergedExtraBanned,
          current,
        });
        return;
      }

      // Support unified Stage 1 JSON (`should_reply`, `reply_mode`, `length_mode`, `exit_engaged`, `reply`, `used_open_loop_ids`),
      // legacy `{ text, sticker_id / sticker_intent }`, and plain-text fallback with `[STICKER:id]`.
      const decision = parseWeChatSocialStage1Output(answer.text, contentDensity === 'high' ? 'clear' : 'short');
      const shouldExitEngagedAfterTurn = decision.exitEngaged;
      const maybeExitEngaged = () => {
        if (shouldExitEngagedAfterTurn && (turnMsg.isGroup || turnMsg.chatId.endsWith('@chatroom'))) {
          this.proactive.exitGroupEngaged(turnMsg.chatId);
        }
      };
      if (decision.malformedProtocol) {
        host.log.warn('WeChat Stage 1 returned malformed protocol JSON; salvaged or suppressed safely', {
          chatId: turnMsg.chatId,
          shouldReply: decision.shouldReply,
          replyMode: decision.replyMode,
          rawPreview: answer.text.slice(0, 160),
        });
      }
      if (!decision.shouldReply || decision.replyMode === 'silent') {
        host.log.info('WeChat isolated cognition chose silence', {
          chatId: turnMsg.chatId,
          replyGate: Boolean(turnReplyGate),
          structured: decision.structured,
          exitEngaged: decision.exitEngaged,
          ...(decision.valueCheck ? { valueCheck: decision.valueCheck.slice(0, 80) } : {}),
        });
        maybeExitEngaged();
        return;
      }
      let replyText = decision.replyMode === 'sticker_only' ? '' : decision.reply;
      let selectedStickerPath: string | null = null;
      let selectedStickerId: string | undefined;
      const usedOpenLoopIds = decision.usedOpenLoopIds;
      const stickerCarrier = decision.replyMode === 'sticker_only' ? decision.reply : replyText;
      const explicitStickerCandidates: string[] = [];
      if (decision.stickerId) explicitStickerCandidates.push(decision.stickerId);
      const stickerTagMatch = stickerCarrier.match(/\[STICKER:([^\]\r\n]*)\]/);
      if (stickerTagMatch?.[1]) explicitStickerCandidates.push(stickerTagMatch[1]);
      if (explicitStickerCandidates.length === 0 && decision.stickerIntent && this.stickerVault) {
        const candidate = this.stickerVault.recallForIntent(decision.stickerIntent, turnMsg.chatId,
          { limit: 3, intentMode, familiarity, sourceVisible: this.opts.socialSourceVisible })[0];
        if (candidate) explicitStickerCandidates.push(candidate.id);
      }
      if (this.stickerVault) {
        for (const candidateId of explicitStickerCandidates) {
          const rec = this.stickerVault.getById(candidateId);
          if (rec && intentMode !== 'serious' && (rec.tone_level !== 'sarcastic' || familiarity === 'close') && (rec.scope === turnMsg.chatId || rec.scope === 'global')) {
            selectedStickerPath = rec.file_path;
            selectedStickerId = rec.id;
            break;
          }
        }
      }
      replyText = replyText.replace(/\[STICKER:[^\]]*\]/g, '').trim();
      if ((!replyText || isWeChatSilentStageDirection(replyText)) && !selectedStickerPath) {
        host.log.info('WeChat isolated cognition emitted silent stage direction; suppressing', { chatId: turnMsg.chatId, replyGate: Boolean(turnReplyGate) });
        maybeExitEngaged();
        return;
      }

      // Only run legacy post-text sticker pairing if explicitly enabled and response was unstructured plain text
      if (!decision.structured && !selectedStickerPath && replyText && intentMode !== 'serious' && this.stickerVault && wechatCfg.autoStickerPairingEnabled) {
        const paired = await selectPairedStickerForReply({
          vault: this.stickerVault,
          replyText,
          contextText: turnMsg.text,
          chatId: turnMsg.chatId,
          intentMode,
          familiarity,
          sourceVisible: this.opts.socialSourceVisible,
          judgeEndpoint: this.opts.getVisionEndpoint?.() ?? null,
          localStyleModelUrl: wechatCfg.localStyleModelUrl,
          localStyleModelName: wechatCfg.localStyleModelName,
        }).catch(() => null);
        if (paired) {
          selectedStickerPath = paired.file_path;
          selectedStickerId = paired.id;
        }
      }

      // Pre-send context freshness verification (Plan §6.5 #2)
      if (turnMsg.isGroup || turnMsg.chatId.endsWith('@chatroom')) {
        const freshness = checkPreSendFreshness(snapshotTs, this.groupContextBuffers.get(turnMsg.chatId) ?? [], {
          isProactive: turnProactive,
          isDirectMentionOrQuestion: this.policy.isDirectWakeup(turnMsg),
        });
        if (freshness.action === 'cancel') {
          maybeExitEngaged();
          return;
        }
        if (freshness.action === 'quote_or_transition' && freshness.transitionPrefix && replyText && !replyText.startsWith('刚爬楼')) {
          replyText = `${freshness.transitionPrefix}${replyText}`;
        }
      }

      const snap = this.policy.snapshot();
      if (!current()) return;
      const baseCleanedReply = sanitizeBannedWeChatPhrases(sanitizeWeChatPlainText(replyText), mergedExtraBanned);
      const backstoryCheck = sanitizePseudoHumanBackstory(baseCleanedReply);
      if (backstoryCheck.matched) {
        host.log.warn('WeChat outbound pseudo-human backstory guard triggered', {
          chatId: turnMsg.chatId,
          reason: backstoryCheck.reason,
        });
      }
      const cleanedReply = backstoryCheck.text;
      if (!cleanedReply && !selectedStickerPath) {
        maybeExitEngaged();
        return;
      }
      const baseBubbleCap = snap.maxBubblesPerTurn > 0 ? snap.maxBubblesPerTurn : DEFAULT_WECHAT_POLICY.maxBubblesPerTurn;
      // Keep group `short` replies concise (<= 2 bubbles) without cutting `clear` mode or owner private DMs
      const bubbleSplitCap = (isGroupChat && decision.lengthMode === 'short')
        ? Math.min(baseBubbleCap, 2)
        : baseBubbleCap;
      const rawBubbles: OutboundBubble[] = splitOutboundBubbles(cleanedReply, bubbleSplitCap, { lengthMode: decision.lengthMode })
        .map((segment) => ({ kind: 'text' as const, text: segment }));
      if (selectedStickerPath) {
        rawBubbles.push({ kind: 'sticker', imagePath: selectedStickerPath, ...(selectedStickerId ? { stickerId: selectedStickerId } : {}) });
      }
      const bubbles = snap.rateLimitsEnabled
        ? enforceTurnBubbleBudget(rawBubbles, snap.maxBubblesPerTurn > 0 ? snap.maxBubblesPerTurn : rawBubbles.length, snap.maxStickersPerTurn)
        : rawBubbles;
      const deliveredTexts: string[] = [];
      const describeSentSticker = (bubble: Extract<OutboundBubble, { kind: 'sticker' }>): string => {
        const rec = (bubble.stickerId ? this.stickerVault?.getById(bubble.stickerId) : null)
          ?? this.stickerVault?.findByFilePath(bubble.imagePath);
        const label = rec?.ocr_text?.trim()
          || rec?.emotion_tags?.[0]?.trim()
          || rec?.visual_vibe?.trim().slice(0, 18)
          || '表情包';
        return `[我发了表情包: ${label}]`;
      };
      const dispatchSnapshotTs = this.groupContextBuffers.get(turnMsg.chatId)?.at(-1)?.timestamp ?? snapshotTs;
      const sendContext = {
        turnId: `social:${randomUUID()}`,
        assertFresh: () => {
          if (this.policy.isChatMuted(turnMsg.chatId)) {
            throw new WeChatDispatchCancelled('Chat was muted mid-turn; cancelling remaining bubbles');
          }
          if (rawEvents.some(event => event.meta?.sourceId && this.opts.socialSourceVisible?.(String(event.meta.sourceId)) === false)) {
            throw new WeChatDispatchCancelled('Conversation source is no longer visible');
          }
          if (!turnMsg.isGroup && !turnMsg.chatId.endsWith('@chatroom')) return;
          const verdict = checkPreSendFreshness(dispatchSnapshotTs, this.groupContextBuffers.get(turnMsg.chatId) ?? [], {
            isProactive: turnProactive, isDirectMentionOrQuestion: this.policy.isDirectWakeup(turnMsg),
          });
          if (verdict.action !== 'send') throw new WeChatDispatchCancelled('Conversation changed while queued; regenerate with fresh context or a quote');
        },
      };
      await this.policy.withChatTurnLock(turnMsg.chatId, async () => {
        for (const bubble of bubbles) {
          if (!current() || this.policy.isChatMuted(turnMsg.chatId)) break;
          const result = bubble.kind === 'sticker'
            ? await this.handleSend({ chat_id: turnMsg.chatId, image_path: bubble.imagePath }, undefined, current, turnProactive, sendContext)
            : await this.handleSend({ chat_id: turnMsg.chatId, text: bubble.text }, undefined, current, turnProactive, sendContext);
          if (result.failed) {
            host.log.warn('WeChat social bubble send failed', { chatId: turnMsg.chatId, reason: result.text.slice(0, 200) });
            break;
          }
          if (result.text.includes('status_unknown')) {
            if (result.submission === 'submitted') {
              deliveredTexts.push(bubble.kind === 'text' ? bubble.text : describeSentSticker(bubble));
              host.log.debug('WeChat social bubble submitted without delivery ack (continuing)', {
                chatId: turnMsg.chatId,
                submission: 'submitted',
                note: result.text.slice(0, 160),
              });
              continue;
            }
            host.log.warn('WeChat social bubble ambiguous unsubmitted abort', {
              chatId: turnMsg.chatId,
              submission: result.submission ?? 'unknown',
              note: result.text.slice(0, 160),
            });
            break;
          }
          deliveredTexts.push(bubble.kind === 'text' ? bubble.text : describeSentSticker(bubble));
        }
      });
      if (deliveredTexts.length > 0 && current()) {
        const completedAt = Date.now();
        this.lastXiReplyByChat.set(turnMsg.chatId, { text: deliveredTexts.join('\n'), at: completedAt });
        this.lastSocialReplyCompletedAtByChat.set(turnMsg.chatId, completedAt);
        for (const loop of (briefPayload.openLoops ?? [])) if (usedOpenLoopIds.includes(loop.id)) this.socialStore?.closeOpenLoop(loop.id, turnMsg.chatId);
        if (turnMsg.isGroup || turnMsg.chatId.endsWith('@chatroom')) {
          this.pushGroupSample(turnMsg.chatId, {
            chatId: turnMsg.chatId,
            senderId: '__xi_self__',
            senderName: '曦',
            isGroup: true,
            isMentionedMe: false,
            fromSelf: true,
            text: deliveredTexts.join('\n'),
            timestamp: Math.max(completedAt, (turnMsg.timestamp ?? 0) + 1),
          });
          if (shouldExitEngagedAfterTurn) {
            this.proactive.exitGroupEngaged(turnMsg.chatId);
          } else if (!turnReplyGate && (this.policy.isDirectWakeup(turnMsg) || Boolean(this.proactive.getGroupEngagedState(turnMsg.chatId)))) {
            this.proactive.touchGroupEngaged(turnMsg.chatId, new Date(completedAt), turnMsg.senderId);
          }
          if (turnReplyGate) this.proactive.recordGroupNaturalReply(turnMsg.chatId);
        }
        await host.pushEvent({
          type: 'wechat.social-reply',
          source: this.id,
          origin: 'external',
          ts: new Date().toISOString(),
          text: deliveredTexts.join('\n'),
          senderKey: turnMsg.chatId,
          meta: { chatId: turnMsg.chatId, domain: 'social-context', bubbleCount: deliveredTexts.length },
        }, { deliver: false });
        this.opts.onSocialActivity?.({
          kind: turnText.includes('[微信群在场跟聊') ? 'engaged_chat' : 'group_reply',
          mood: 'warm',
          highlight: '刚在微信群里跟大家搭了话，气氛挺热闹的。',
          at: Date.now(),
        });
      } else {
        maybeExitEngaged();
      }
    };

    const tail = this.socialTails.get(chatId) ?? Promise.resolve();
    this.activeSocialChats.add(chatId);
    this.activeSocialTurnStartedAt.set(chatId, Date.now());
    const next = tail.catch(() => undefined).then(async () => {
      try {
        await executeOneTurn({ msg, text, proactive, alreadyLogged, replyGate: opts.replyGate });
        while (current() && this.pendingSocialTurns.has(chatId)) {
          const coalesced = this.pendingSocialTurns.get(chatId)!;
          this.pendingSocialTurns.delete(chatId);
          this.activeSocialTurnStartedAt.set(chatId, Date.now());
          await executeOneTurn(coalesced);
        }
      } finally {
        this.activeSocialChats.delete(chatId);
        this.activeSocialTurnStartedAt.delete(chatId);
        this.pendingSocialTurns.delete(chatId);
      }
    });
    this.socialTails.set(chatId, next);
    try { await next; } finally { if (this.socialTails.get(chatId) === next) this.socialTails.delete(chatId); }
  }

  /** Awaits all active detached group task jobs (used in tests and clean shutdown checks). */
  async waitForGroupTaskJobs(): Promise<void> {
    await Promise.allSettled([...this.groupTaskJobs]);
  }

  private async sendGroupTaskText(
    host: WorldHost,
    chatId: string,
    rawText: string,
    extraBanned: readonly string[],
    current: () => boolean,
  ): Promise<boolean> {
    if (!current() || this.policy.isChatMuted(chatId)) return false;
    const cleaned = sanitizeBannedWeChatPhrases(sanitizeWeChatPlainText(rawText), extraBanned);
    if (!cleaned) return false;
    const snap = this.policy.snapshot();
    const bubbleSplitCap = snap.maxBubblesPerTurn > 0 ? snap.maxBubblesPerTurn : DEFAULT_WECHAT_POLICY.maxBubblesPerTurn;
    const segments = splitOutboundBubbles(cleaned, bubbleSplitCap);
    const delivered: string[] = [];
    const sendContext = {
      turnId: `group-task:${randomUUID()}`,
      assertFresh: () => {
        if (this.policy.isChatMuted(chatId)) {
          throw new WeChatDispatchCancelled('Chat was muted mid-task; cancelling remaining bubbles');
        }
      },
    };
    await this.policy.withChatTurnLock(chatId, async () => {
      for (const seg of segments) {
        if (!current() || this.policy.isChatMuted(chatId)) break;
        const res = await this.handleSend({ chat_id: chatId, text: seg }, undefined, current, false, sendContext);
        if (res.failed) break;
        if (res.text.includes('status_unknown') && res.submission !== 'submitted') break;
        delivered.push(seg);
      }
    });
    if (delivered.length > 0 && current()) {
      this.pushGroupSample(chatId, {
        chatId,
        senderId: '__xi_self__',
        senderName: '曦',
        isGroup: true,
        isMentionedMe: false,
        fromSelf: true,
        text: delivered.join('\n'),
        timestamp: Date.now(),
      });
      await host.pushEvent({
        type: 'wechat.social-reply',
        source: this.id,
        origin: 'external',
        ts: new Date().toISOString(),
        text: delivered.join('\n'),
        senderKey: chatId,
        meta: { chatId, domain: 'social-context', bubbleCount: delivered.length, groupTask: true },
      }, { deliver: false });
      return true;
    }
    return false;
  }

  private async handleGroupTaskAction(params: {
    host: WorldHost;
    msg: WeChatInboundMessage;
    action: ParsedGroupTaskAction;
    cfg: WeChatGroupTaskConfig;
    timezone: string;
    todayKey: string;
    extraBanned: readonly string[];
    current: () => boolean;
  }): Promise<void> {
    const { host, msg, action, cfg, timezone, todayKey, extraBanned, current } = params;
    const executor = this.opts.groupTaskExecutor;
    if (!executor || !current() || this.policy.isChatMuted(msg.chatId)) return;

    if (action.action === 'web_search') {
      if (!cfg.webSearchEnabled) {
        await this.sendGroupTaskText(host, msg.chatId, '群里查网页这个开关现在没开呢', extraBanned, current);
        return;
      }
      const usage = this.socialStore?.getGroupTaskUsage(msg.chatId, msg.senderId, todayKey, 'web_search') ?? { usedCount: 0, lastUsedAt: 0 };
      if (usage.lastUsedAt > 0 && Date.now() - usage.lastUsedAt < cfg.searchCooldownMs) {
        await this.sendGroupTaskText(host, msg.chatId, '刚查完一条，歇几秒再搜哈', extraBanned, current);
        return;
      }
      let safeUrl: string | undefined;
      if (action.url) {
        const checked = validatePublicGroupUrl(action.url);
        if (!checked.ok) {
          host.log.warn('Rejected non-public WeChat group web lookup URL', { chatId: msg.chatId, reason: checked.reason });
          await this.sendGroupTaskText(host, msg.chatId, '这个链接打不开，只能看公开网页哈', extraBanned, current);
          return;
        }
        safeUrl = checked.url;
      }
      if (action.ack) {
        await this.sendGroupTaskText(host, msg.chatId, action.ack, extraBanned, current);
      }
      const lookup = await executor.runWebLookup({
        ...(action.query ? { query: action.query } : {}),
        ...(safeUrl ? { url: safeUrl } : {}),
      });
      if (!current() || this.policy.isChatMuted(msg.chatId)) return;
      this.socialStore?.recordGroupTaskUsage(msg.chatId, msg.senderId, todayKey, 'web_search');
      if (!lookup.ok || !lookup.text?.trim()) {
        const reasonText = lookup.error === 'browser_busy'
          ? '浏览器这会儿正忙着呢，等下再帮你查'
          : '刚搜了一下没拉到内容，换个关键词试试？';
        await this.sendGroupTaskText(host, msg.chatId, reasonText, extraBanned, current);
        return;
      }
      const now = new Date();
      const summaryAnswer = await host.cognition!.request({
        brief: JSON.stringify({
          purpose: 'group_web_search_summary',
          chatId: msg.chatId,
          currentTime: { iso: now.toISOString(), timezone, local: now.toLocaleString('sv-SE', { timeZone: timezone }) },
          question: msg.text.slice(0, 400),
          query: action.query ?? null,
          webResult: {
            title: (lookup.title ?? '').slice(0, 160),
            url: (lookup.url ?? safeUrl ?? '').slice(0, 300),
            text: lookup.text.slice(0, 2500),
          },
        }),
        tools: [],
      });
      if (!current() || this.policy.isChatMuted(msg.chatId)) return;
      if ('error' in summaryAnswer || !summaryAnswer.text.trim()) {
        await this.sendGroupTaskText(host, msg.chatId, '刚搜到了页面但总结卡住了，待会再试试', extraBanned, current);
        return;
      }
      const summaryDecision = parseWeChatSocialStage1Output(summaryAnswer.text, 'clear');
      const summaryText = summaryDecision.reply.replace(/\[STICKER:[^\]]*\]/g, '').trim() || summaryAnswer.text.trim();
      await this.sendGroupTaskText(host, msg.chatId, summaryText, extraBanned, current);
      return;
    }

    // action === 'generate_image'
    if (!cfg.webImageGenEnabled) {
      await this.sendGroupTaskText(host, msg.chatId, '群里画图功能现在关着呢', extraBanned, current);
      return;
    }
    const promptCheck = validateGroupImagePrompt(action.prompt);
    if (!promptCheck.ok) {
      host.log.warn('Rejected WeChat group image prompt', { chatId: msg.chatId, senderId: msg.senderId, reason: promptCheck.reason });
      await this.sendGroupTaskText(host, msg.chatId, '这个画面不太方便画，换个正常的想法吧', extraBanned, current);
      return;
    }
    const usage = this.socialStore?.getGroupTaskUsage(msg.chatId, msg.senderId, todayKey, 'generate_image') ?? { usedCount: 0, lastUsedAt: 0 };
    if (usage.usedCount >= cfg.dailyImageQuotaPerUser) {
      await this.sendGroupTaskText(host, msg.chatId, `你今天 ${cfg.dailyImageQuotaPerUser} 张画图配额用完啦，明天再找我画`, extraBanned, current);
      return;
    }
    if (usage.lastUsedAt > 0 && Date.now() - usage.lastUsedAt < cfg.imageCooldownMs) {
      await this.sendGroupTaskText(host, msg.chatId, '刚画完一张先歇几十秒，等会再叫我', extraBanned, current);
      return;
    }
    if (this.groupImageJobActive || executor.isBusy?.()) {
      await this.sendGroupTaskText(host, msg.chatId, '我手头还在画另一张图呢，等画完再叫我', extraBanned, current);
      return;
    }

    this.groupImageJobActive = true;
    const ackCandidates = ['行 等我画一下', '收到 我这就画', '好嘞 稍等出图', '没问题 等我画张看看', '行 这就帮你画'];
    const defaultAck = ackCandidates[usage.usedCount % ackCandidates.length] ?? '行 等我画一下';
    await this.sendGroupTaskText(host, msg.chatId, action.ack || defaultAck, extraBanned, current);

    const safeChatSlug = msg.chatId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'group';
    const taskSlug = `wxgrp-${safeChatSlug}-${Date.now().toString(36)}`;
    const job = (async () => {
      try {
        const gen = await executor.runWebImageGeneration({
          prompt: promptCheck.prompt,
          taskSlug,
        });
        if (!current() || this.policy.isChatMuted(msg.chatId)) return;
        if (!gen.ok || !gen.filePath || !existsSync(gen.filePath)) {
          host.log.warn('WeChat group web image generation failed', {
            chatId: msg.chatId,
            senderId: msg.senderId,
            error: gen.error ?? 'missing_file',
          });
          const errText = gen.error === 'image_generation_disabled'
            ? '网页生图开关现在没开，画不了呢'
            : gen.error === 'browser_busy'
              ? '浏览器刚被占用了，等下再试吧'
              : '刚才画图那边抽风没出图，晚点再试试吧';
          await this.sendGroupTaskText(host, msg.chatId, errText, extraBanned, current);
          return;
        }

        let deliverablePath = gen.filePath;
        if (this.opts.socialDataDir) {
          const outDir = join(this.opts.socialDataDir, 'group-generated', safeChatSlug);
          mkdirSync(outDir, { recursive: true });
          const ext = extname(gen.filePath) || '.png';
          const copied = join(outDir, `${Date.now()}-${randomUUID().slice(0, 8)}${ext}`);
          copyFileSync(gen.filePath, copied);
          deliverablePath = copied;
        }

        if (!current() || this.policy.isChatMuted(msg.chatId)) return;
        const sendContext = {
          turnId: `group-image:${randomUUID()}`,
          assertFresh: () => {
            if (this.policy.isChatMuted(msg.chatId)) {
              throw new WeChatDispatchCancelled('Chat muted before generated image send');
            }
          },
        };
        const imgRes = await this.policy.withChatTurnLock(msg.chatId, () =>
          this.handleSend({ chat_id: msg.chatId, image_path: deliverablePath }, undefined, current, false, sendContext));
        if (imgRes.failed || (imgRes.text.includes('status_unknown') && imgRes.submission !== 'submitted')) {
          host.log.warn('WeChat group generated image send failed', { chatId: msg.chatId, reason: imgRes.text.slice(0, 200) });
          await this.sendGroupTaskText(host, msg.chatId, '图画好了但刚才没发出去，稍后再试试', extraBanned, current);
          return;
        }

        const updated = this.socialStore?.recordGroupTaskUsage(msg.chatId, msg.senderId, todayKey, 'generate_image');
        const remaining = Math.max(0, cfg.dailyImageQuotaPerUser - (updated?.usedCount ?? (usage.usedCount + 1)));
        const whoPrefix = msg.senderName?.trim() ? `${msg.senderName.trim()} ` : '';
        const doneText = remaining === 0
          ? `${whoPrefix}画好啦，你今天 ${cfg.dailyImageQuotaPerUser} 张配额刚好用完咯`
          : `${whoPrefix}画好啦，今天还能画 ${remaining} 张`;
        await this.sendGroupTaskText(host, msg.chatId, doneText, extraBanned, current);
        this.pushGroupSample(msg.chatId, {
          chatId: msg.chatId,
          senderId: '__xi_self__',
          senderName: '曦',
          isGroup: true,
          isMentionedMe: false,
          fromSelf: true,
          text: `[我按群友请求生成并发送了图片 · ${gen.provider ?? 'web'}]`,
          timestamp: Date.now(),
        });
        this.opts.onSocialActivity?.({
          kind: 'group_reply',
          mood: 'excited',
          highlight: '刚帮群友画完一张图发群里了。',
          at: Date.now(),
        });
      } catch (err) {
        host.log.warn('WeChat group image task threw', { chatId: msg.chatId, error: String(err) });
        if (current() && !this.policy.isChatMuted(msg.chatId)) {
          await this.sendGroupTaskText(host, msg.chatId, '刚才画图出点小状况，晚点再试试吧', extraBanned, current);
        }
      } finally {
        this.groupImageJobActive = false;
      }
    })();
    this.groupTaskJobs.add(job);
    void job.finally(() => { this.groupTaskJobs.delete(job); });
  }

  private privateProactiveVerdict(chatId: string, explicitReminder = false): { allowed: boolean; reason?: string } {
    const owner = this.policy.resolveSenderRole(chatId, chatId) === 'owner';
    if (!owner && (this.socialStore?.getProfile(chatId, chatId)?.tier ?? 'stranger') === 'stranger')
      return { allowed: false, reason: 'New external contacts do not receive proactive outreach.' };
    if (owner && !explicitReminder && this.opts.getDesktopSnapshot
      && selectOwnerProactiveChannel(this.opts.getDesktopSnapshot()) !== 'wechat')
      return { allowed: false, reason: 'Owner check-in stays on desktop while present or idle state is unknown.' };
    return this.proactive.canProactivelyMessageOwner(new Date(), chatId, explicitReminder);
  }

  ownerHeartbeatRoute(quietSeconds: number, now = Date.now()): { channel: 'desktop' | 'wechat' | 'silent'; chatId?: string; openLoops?: unknown[] } {
    if (selectOwnerProactiveChannel(this.opts.getDesktopSnapshot?.(), now) === 'desktop') return { channel: 'desktop' };
    const owner = this.policy.snapshot().ownerIds.find(id => this.policy.snapshot().allowedPrivateUsers.includes(id));
    if (!owner || !this.privateProactiveVerdict(owner).allowed) return { channel: 'silent' };
    const loops = this.socialStore?.listOpenLoops(owner, now, this.opts.socialSourceVisible) ?? [];
    const due = this.socialStore?.listDueFollowUps(now, owner).some(item => !item.sourceDocumentId || this.opts.socialSourceVisible?.(item.sourceDocumentId) !== false);
    if (!due && !loops.length && quietSeconds < 30 * 60) return { channel: 'silent' };
    return { channel: 'wechat', chatId: owner, openLoops: loops };
  }

  async flushDueFollowUps(): Promise<void> {
    this.checkProactiveColdSilence();
    const host = this.host;
    const social = this.socialStore;
    if (this.followUpsRunning || !host?.cognition || !social || !this.opts.readConfig().enabled || !this.opts.readConfig().proactive.enabled) return;
    for (const [chatId, messages] of this.groupContextBuffers) {
      if (Date.now() - (messages.at(-1)?.timestamp ?? Date.now()) >= 15 * 60_000) this.captureEndedTopic(chatId, messages);
    }
    this.followUpsRunning = true;
    try {
      for (const item of social.listDueFollowUps()) {
        const sourceCurrent = () => !item.sourceDocumentId || this.opts.socialSourceVisible?.(item.sourceDocumentId) !== false;
        if (!sourceCurrent()) { social.settleFollowUp(item.id, 'expired'); continue; }
        const isGroup = item.chatId.endsWith('@chatroom');
        const privateEligible = isGroup || this.policy.resolveSenderRole(item.chatId, item.chatId) === 'owner'
          || (social.getProfile(item.chatId, item.targetSenderId)?.tier ?? 'stranger') !== 'stranger';
        const permitted = () => privateEligible && this.opts.readConfig().enabled && this.opts.readConfig().proactive.enabled
          && this.policy.checkOutbound(item.chatId, Date.now(), false).allowed
          && (isGroup ? this.proactive.canProactivelyMessageGroup(item.chatId, new Date(), true) : this.privateProactiveVerdict(item.chatId, true)).allowed;
        if (!permitted() || !social.claimFollowUp(item.id)) continue;
        try {
          const snapshotTs = this.groupContextBuffers.get(item.chatId)?.at(-1)?.timestamp ?? Date.now();
          const answer = await host.cognition!.request({ brief: JSON.stringify({ purpose: 'follow_up', chatId: item.chatId,
            targetSenderId: item.targetSenderId, targetSenderName: item.targetSenderName,
            commitment: { topic: item.topic, sourceText: item.sourceText, dueAt: item.dueAt },
            history: (this.groupContextBuffers.get(item.chatId) ?? []).slice(-6).map(m => ({ sender: m.senderId, text: m.text })),
            presence: this.opts.getPresenceHint?.() ?? null,
            openLoops: social.listOpenLoops(item.chatId, Date.now(), this.opts.socialSourceVisible),
          }), tools: [] });
          if (this.host !== host) return;
          if (!sourceCurrent()) { social.settleFollowUp(item.id, 'expired'); continue; }
          if ('error' in answer || !answer.text.trim() || !permitted()) {
            social.settleFollowUp(item.id, 'pending', Date.now() + 30 * 60_000); continue;
          }
          const followDecision = parseWeChatSocialStage1Output(answer.text, 'short');
          const followUpText = followDecision.shouldReply ? followDecision.reply.replace(/\[STICKER:[^\]]*\]/g, '').trim() : '';
          const usedLoopIds = followDecision.usedOpenLoopIds;
          if (!followUpText) { social.settleFollowUp(item.id, 'pending', Date.now() + 30 * 60_000); continue; }
          const result = await this.handleSend({ chat_id: item.chatId, text: followUpText, follow_up_id: item.id, used_open_loop_ids: usedLoopIds },
            undefined, () => this.host === host && sourceCurrent(), true, {
              turnId: `follow-up:${item.id}`, followUpId: item.id, followUpClaimed: true,
              assertFresh: () => {
                if (!permitted() || !sourceCurrent()) throw new WeChatDispatchCancelled('Follow-up permission changed');
                if (isGroup && checkPreSendFreshness(snapshotTs, this.groupContextBuffers.get(item.chatId) ?? [], { isProactive: true }).action !== 'send') {
                  throw new WeChatDispatchCancelled('Conversation changed while follow-up was queued');
                }
              },
            });
          if (this.host !== host) return;
          if (result.failed) social.settleFollowUp(item.id, 'pending', Date.now() + 30 * 60_000);
          else if (!result.text.includes('status_unknown') || result.submission === 'submitted') {
            await host.pushEvent({ type: 'wechat.social-reply', source: this.id, origin: 'external', ts: new Date().toISOString(),
              senderKey: item.chatId, text: followUpText, meta: { chatId: item.chatId, followUpId: item.id, domain: 'social-context' } }, { deliver: false });
            this.opts.onSocialActivity?.({
              kind: 'followup_completed',
              mood: 'warm',
              highlight: '刚在微信里兑现了一次跨天小记挂，主动问候了一下朋友近况。',
              at: Date.now(),
            });
          }
        } catch (error) {
          if (this.host !== host) return;
          if (social.getFollowUp(item.id)?.status === 'sending') social.settleFollowUp(item.id, 'pending', Date.now() + 30 * 60_000);
          host.log.warn('WeChat follow-up deferred', { error: String(error) });
        }
      }
    } finally { this.followUpsRunning = false; }
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language !== 'zh' && language !== 'zh-Hant';
    const cfg = this.opts.readConfig();
    const snap = this.policy.snapshot();
    return {
      label: en ? 'WeChat (Isolated 4.1.9)' : '微信独立通道',
      lamps: [{
        label: en ? 'WeChat channel' : '微信通道',
        state: cfg.enabled ? 'online' : 'offline',
        hint: cfg.enabled
          ? (en
            ? `Private whitelist: ${snap.allowedPrivateUsers.length}, groups: ${snap.allowedGroupChats.length}`
            : `私聊白名单 ${snap.allowedPrivateUsers.length} 个，群聊白名单 ${snap.allowedGroupChats.length} 个`)
          : (en ? 'Disabled' : '未启用'),
      }],
      panels: [{
        id: 'status',
        title: en ? 'WeChat status' : '微信通道状态',
        getMethods: ['state'],
      }],
      invoke: async (panel, method) => {
        if (panel !== 'status' || method !== 'state') throw new Error(`no method ${panel}.${method}`);
        const liveCfg = this.opts.readConfig();
        const liveSnap = this.policy.snapshot();
        const mutedChats = this.policy.listMutedChats();
        return {
          enabled: liveCfg.enabled,
          replicaBundleId: liveCfg.replicaBundleId,
          allowedPrivateCount: liveSnap.allowedPrivateUsers.length,
          allowedGroupCount: liveSnap.allowedGroupChats.length,
          requireSendApproval: liveSnap.requireSendApproval,
          requireGroupMention: liveSnap.requireGroupMention,
          muted: mutedChats.length > 0,
          mutedCount: mutedChats.length,
        };
      },
      promptDocs: [{
        key: 'worlds.wechat.envPrompt',
        title: en ? 'Isolated WeChat Channel environment' : '独立微信通道环境',
        description: en
          ? 'Describes the isolated 4.1.9 WeChat replica boundary, owner/external separation, media/voice tools, and pacing rules.'
          : '描述独立 4.1.9 微信副本边界、主人/外部权限隔离、全媒体语音收发与拟人社交规范。',
        path: ENV_PROMPT_FILES[this.opts.modelLanguage()],
        role: 'envPrompt',
        vars: [
          { name: 'replicaBundleId', description: en ? 'Dedicated 4.1.9 WeChat replica Bundle ID.' : '独立 4.1.9 微信副本 Bundle ID。' },
          { name: 'allowedPrivate', description: en ? 'Whitelisted private chat IDs.' : '私聊白名单。' },
          { name: 'allowedGroups', description: en ? 'Whitelisted group chat IDs.' : '群聊白名单。' },
        ],
      }],
    };
  }

  envPromptVars(): WorldEnvPromptVars {
    const cfg = this.opts.readConfig();
    const snap = this.policy.snapshot();
    const playbooks = this.opts.getSkillPlaybooksHint?.()?.trim() ?? '';
    return {
      replicaBundleId: cfg.replicaBundleId,
      allowedPrivate: snap.allowedPrivateUsers.join(', ') || '(none)',
      allowedGroups: snap.allowedGroupChats.join(', ') || '(none)',
      ...(playbooks ? { skillPlaybooks: playbooks } : {}),
    };
  }

  /** Recalls active operational lessons recorded under `wechat_ops` (closing the write/read loop). */
  recallOpsLessons(limit = 3): string[] {
    if (!this.experienceLog) return [];
    const items = this.experienceLog.recallRelevant({
      category: 'wechat_ops',
      includeFailed: true,
      limit: Math.max(1, Math.min(8, limit)),
    });
    return items.map((item) => this.experienceLog!.formatLesson(item));
  }

  /**
   * Produces a strictly desensitized digest of recent WeChat social growth (sticker learning,
   * relationship familiarity progress, follow-up completions, and ops lessons) with ZERO raw
   * chat_id, wxid, display_name, or private transcripts — safe to feed into desktop banter & Growth.
   */
  getDesensitizedGrowthDigest(windowHours = 24, now = Date.now()): WeChatSocialGrowthDigest {
    const hours = Math.max(1, Math.min(168, Math.round(windowHours)));
    const sinceMs = now - hours * 3_600_000;
    const social = this.socialStore?.summarizeRecentGrowth(sinceMs, this.opts.socialSourceVisible) ?? {
      activeContactsCount: 0,
      totalInteractionsInWindow: 0,
      warmOrCloseFriendsCount: 0,
      completedFollowUpsCount: 0,
      pendingFollowUpsCount: 0,
      sharedMemeHighlights: [],
    };
    const learnedStickers = this.stickerVault?.recentLearnedHighlights(sinceMs, 4, this.opts.socialSourceVisible) ?? [];
    const recentOpsLessons = this.recallOpsLessons(3);

    const parts: string[] = [];
    if (social.activeContactsCount > 0) {
      parts.push(`近 ${hours} 小时在微信互动了 ${social.activeContactsCount} 位对象（累计熟络好友 ${social.warmOrCloseFriendsCount} 位）`);
    }
    if (learnedStickers.length > 0) {
      parts.push(`新学会 ${learnedStickers.length} 张梗图：${learnedStickers.slice(0, 2).join('、')}`);
    }
    if (social.completedFollowUpsCount > 0) {
      parts.push(`完成了 ${social.completedFollowUpsCount} 次跨天小记挂问候`);
    } else if (social.pendingFollowUpsCount > 0) {
      parts.push(`心里还记挂着 ${social.pendingFollowUpsCount} 件群友/朋友的小事`);
    }
    const summaryText = parts.length > 0 ? parts.join('；') + '。' : null;

    return {
      windowHours: hours,
      activeContactsCount: social.activeContactsCount,
      warmOrCloseFriendsCount: social.warmOrCloseFriendsCount,
      completedFollowUpsCount: social.completedFollowUpsCount,
      pendingFollowUpsCount: social.pendingFollowUpsCount,
      learnedStickers,
      sharedMemeHighlights: social.sharedMemeHighlights,
      recentOpsLessons,
      summaryText,
    };
  }

  async flushSilentGroupChatter(now = new Date()): Promise<void> {
    this.checkProactiveColdSilence(now.getTime());
    const host = this.host;
    const cfg = this.opts.readConfig();
    if (this.silentChatterRunning || !host?.cognition || !cfg.enabled || !cfg.proactive.enabled || !cfg.proactive.silentGroupChatterEnabled) return;
    this.silentChatterRunning = true;
    try {
      const groups = this.policy.snapshot().allowedGroupChats;
      for (const groupId of groups) {
        if (this.host !== host) return;
        if (this.policy.isChatMuted(groupId) || this.activeSocialChats.has(groupId)) continue;
        const buf = this.groupContextBuffers.get(groupId) ?? [];
        const lastBufTs = buf.at(-1)?.timestamp ?? 0;
        const lastActivityAt = lastBufTs > 0 ? lastBufTs : this.startedAt;
        const verdict = this.proactive.evaluateSilentGroupChatter(groupId, lastActivityAt, now);
        if (!verdict.allowed) continue;

        const current = () => this.host === host && this.opts.readConfig().enabled && !this.policy.isChatMuted(groupId);
        const openLoops = this.socialStore?.listOpenLoops(groupId, now.getTime(), this.opts.socialSourceVisible) ?? [];
        const timezone = this.opts.timezone?.() || Intl.DateTimeFormat().resolvedOptions().timeZone;
        const stickerCandidates = this.stickerVault
          ? this.stickerVault.recallForIntent('打招呼 吃瓜 摸鱼 开心', groupId, {
              limit: 3, intentMode: 'chitchat', familiarity: 'acquaintance', sourceVisible: this.opts.socialSourceVisible,
            }).map((s) => ({ id: s.id, emotion_tags: s.emotion_tags, ocr_text: s.ocr_text, usage_rule: s.usage_rule }))
          : [];
        const readyMemes = this.opts.getReadyMemes?.(3) ?? [];
        const chatterAmbient = this.opts.getAmbientMoodHint?.() ?? null;
        const chatterPublicSelf = this.opts.getPublicSelfCard?.() ?? null;
        const answer = await host.cognition.request({
          brief: JSON.stringify({
            purpose: 'silent_group_chatter',
            chatId: groupId,
            currentTime: { iso: now.toISOString(), timezone, local: now.toLocaleString('sv-SE', { timeZone: timezone }) },
            intentMode: 'chitchat',
            presence: this.opts.getPresenceHint?.() ?? null,
            ...(chatterAmbient ? { ambientMood: { expression: chatterAmbient.expression, mood: chatterAmbient.mood, intensity: chatterAmbient.intensity, energy: chatterAmbient.energy } } : {}),
            ...(chatterPublicSelf ? { publicSelfCard: chatterPublicSelf } : {}),
            openLoops,
            groupMemes: this.stickerVault?.summarizeGroupMemes(groupId, 5, this.opts.socialSourceVisible) ?? [],
            ...(readyMemes.length > 0 ? { readyMemes } : {}),
            ...(stickerCandidates.length > 0 ? { stickerCandidates } : {}),
            ...(cfg.styleRewriteMode !== 'off' && cfg.localStyleModelUrl ? { localStyleModel: { baseUrl: cfg.localStyleModelUrl, model: cfg.localStyleModelName || 'local-wechat-lora', mode: cfg.styleRewriteMode, ...(cfg.styleRewriteAuditLog ? { auditLog: true } : {}) } } : {}),
            history: buf.slice(-6).map((m) => ({ role: 'participant', ...(m.senderName ? { sender: m.senderName } : {}), text: m.text })),
          }),
          tools: [],
        });
        if (!current() || 'error' in answer) continue;
        const chatterDecision = parseWeChatSocialStage1Output(answer.text, 'short');
        if (!chatterDecision.shouldReply || chatterDecision.replyMode === 'silent') continue;
        let replyText = chatterDecision.replyMode === 'sticker_only' ? '' : chatterDecision.reply;
        let selectedStickerPath: string | null = null;
        const usedOpenLoopIds = chatterDecision.usedOpenLoopIds;
        const chatterCarrier = chatterDecision.replyMode === 'sticker_only' ? chatterDecision.reply : replyText;
        const tagMatch = chatterCarrier.match(/\[STICKER:([^\]\r\n]*)\]/);
        const explicitId = chatterDecision.stickerId || tagMatch?.[1] || '';
        if (explicitId && this.stickerVault) {
          const rec = this.stickerVault.getById(explicitId);
          if (rec && rec.tone_level !== 'sarcastic' && (rec.scope === groupId || rec.scope === 'global')) {
            selectedStickerPath = rec.file_path;
          }
        }
        replyText = sanitizeWeChatPlainText(replyText.replace(/\[STICKER:[^\]]*\]/g, '').trim());
        if ((!replyText || isWeChatSilentStageDirection(replyText)) && !selectedStickerPath) continue;
        if (!chatterDecision.structured && !selectedStickerPath && replyText && this.stickerVault && cfg.autoStickerPairingEnabled) {
          const paired = await selectPairedStickerForReply({
            vault: this.stickerVault,
            replyText,
            chatId: groupId,
            intentMode: 'chitchat',
            familiarity: 'acquaintance',
            sourceVisible: this.opts.socialSourceVisible,
            judgeEndpoint: this.opts.getVisionEndpoint?.() ?? null,
            localStyleModelUrl: cfg.localStyleModelUrl,
            localStyleModelName: cfg.localStyleModelName,
          }).catch(() => null);
          if (paired) selectedStickerPath = paired.file_path;
        }
        const snap = this.policy.snapshot();
        const bubbleCap = snap.maxBubblesPerTurn > 0 ? snap.maxBubblesPerTurn : DEFAULT_WECHAT_POLICY.maxBubblesPerTurn;
        const segments = splitOutboundBubbles(replyText, bubbleCap, { lengthMode: chatterDecision.lengthMode });
        const turnId = `silent-chatter:${randomUUID()}`;
        let sentAny = false;
        await this.policy.withChatTurnLock(groupId, async () => {
          for (let i = 0; i < segments.length; i += 1) {
            if (!current()) break;
            const res = await this.handleSend({
              chat_id: groupId,
              text: segments[i],
              ...(i === 0 && usedOpenLoopIds.length > 0 ? { used_open_loop_ids: usedOpenLoopIds } : {}),
            }, undefined, current, true, { turnId, proactiveRecorded: true });
            if (res.failed) break;
            if (!res.text.includes('status_unknown') || res.submission === 'submitted') sentAny = true;
            if (res.text.includes('status_unknown') && res.submission !== 'submitted') break;
          }
          if (sentAny && selectedStickerPath && current()) {
            await this.handleSend({ chat_id: groupId, image_path: selectedStickerPath }, undefined, current, true, { turnId, proactiveRecorded: true });
          }
        });
        if (sentAny) {
          this.proactive.recordSilentGroupChatter(groupId, now);
          this.lastXiReplyByChat.set(groupId, { text: segments.join('\n'), at: now.getTime() });
          this.lastProactiveChatterByChat.set(groupId, { text: segments.join('\n'), at: now.getTime(), replied: false, reported: false });
          await host.pushEvent({
            type: 'wechat.social-reply',
            source: this.id,
            origin: 'external',
            ts: now.toISOString(),
            text: segments.join('\n'),
            senderKey: groupId,
            meta: { chatId: groupId, domain: 'social-context', kind: 'silent_group_chatter', bubbleCount: segments.length },
          }, { deliver: false }).catch(() => undefined);
        }
      }
    } finally {
      this.silentChatterRunning = false;
    }
  }

  private async recaptionPendingStickers(limit = 3): Promise<number> {
    if (!this.stickerVault) return 0;
    const visionEndpoint = this.opts.getVisionEndpoint?.() ?? null;
    if (!visionEndpoint) return 0;
    const pending = this.stickerVault.listNeedingRecaption(limit);
    let updated = 0;
    for (const rec of pending) {
      const described = await describeImageWithVisionEndpoint({
        filePath: rec.file_path,
        purpose: 'sticker',
        endpoint: visionEndpoint,
      }).catch(() => null);
      if (!described?.caption) continue;
      if (isLowQualityStickerRecord({
        emotion_tags: described.emotionTags,
        usage_rule: described.usageRule ?? null,
        visual_vibe: described.caption,
        ocr_text: described.ocrText ?? rec.ocr_text,
      })) continue;
      this.stickerVault.upsertSticker({
        id: rec.id,
        filePath: rec.file_path,
        format: rec.format,
        ...(rec.xml_md5 ? { xmlMd5: rec.xml_md5 } : {}),
        ocrText: described.ocrText || rec.ocr_text || undefined,
        visualVibe: described.caption,
        emotionTags: described.emotionTags.length ? described.emotionTags : rec.emotion_tags,
        usageRule: described.usageRule || rec.usage_rule || undefined,
        ...(described.avoidWhen ? { avoidWhen: described.avoidWhen } : {}),
        toneLevel: described.toneLevel ?? rec.tone_level,
        scope: rec.scope,
        pinned: rec.pinned,
        ...(rec.source_sender_id ? { sourceSenderId: rec.source_sender_id } : {}),
        ...(rec.source_document_id ? { sourceDocumentId: rec.source_document_id } : {}),
      });
      updated += 1;
    }
    return updated;
  }

  private async syncWorkspaceStickers(): Promise<{ pruned: number; purgedPoisoned: number; purgedGifs: number; indexedImported: number; globalDirImported: number; recaptioned: number; afterCount: number }> {
    if (!this.stickerVault || !this.opts.socialDataDir) {
      return { pruned: 0, purgedPoisoned: 0, purgedGifs: 0, indexedImported: 0, globalDirImported: 0, recaptioned: 0, afterCount: 0 };
    }
    const homeDir = dirname(this.opts.socialDataDir);
    const pruned = this.stickerVault.pruneMissingFiles();
    const purged = this.stickerVault.purgePoisonedStickers();
    const mediaCacheDir = join(this.opts.socialDataDir, 'media-cache');
    if (existsSync(mediaCacheDir)) {
      const cutoff = Date.now() - 24 * 3_600_000;
      try {
        for (const entry of readdirSync(mediaCacheDir)) {
          const full = join(mediaCacheDir, entry);
          const st = statSync(full);
          if (st.isFile() && st.mtimeMs < cutoff) unlinkSync(full);
        }
      } catch { /* best-effort cache cleanup */ }
    }
    const beforeCount = this.stickerVault.count();
    let indexedImported = 0;
    let globalDirImported = 0;
    if (existsSync(join(homeDir, 'workspace', 'stickers'))) {
      const indexed = this.stickerVault.importIndexedStickers(homeDir);
      const globalDir = await this.stickerVault.importGlobalDirectory(homeDir, extractLocalImageOcr);
      indexedImported = indexed.imported;
      globalDirImported = globalDir.imported;
    }
    const recaptioned = await this.recaptionPendingStickers(3).catch(() => 0);
    const afterCount = this.stickerVault.count();
    if (pruned > 0 || purged.removedPoisoned > 0 || purged.removedGifs > 0 || recaptioned > 0 || afterCount !== beforeCount || indexedImported > 0 || globalDirImported > 0) {
      this.host?.log.info('WeChat workspace sticker vault synced', {
        pruned,
        purgedPoisoned: purged.removedPoisoned,
        purgedGifs: purged.removedGifs,
        recaptioned,
        beforeCount,
        afterCount,
        indexedImported,
        globalDirImported,
      });
    }
    return {
      pruned,
      purgedPoisoned: purged.removedPoisoned,
      purgedGifs: purged.removedGifs,
      indexedImported,
      globalDirImported,
      recaptioned,
      afterCount,
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.socialStore?.recoverInterruptedFollowUps();
    this.followUpTimer = setInterval(() => { void this.flushDueFollowUps(); }, 60_000);
    this.followUpTimer.unref();
    void this.flushDueFollowUps();
    this.stickerSyncTimer = setInterval(() => {
      void this.syncWorkspaceStickers().catch((err) => {
        host.log.warn('WeChat periodic sticker sync failed', { error: err instanceof Error ? err.message : String(err) });
      });
    }, 10 * 60_000);
    this.stickerSyncTimer.unref();
    this.silentChatterTimer = setInterval(() => {
      void this.flushSilentGroupChatter().catch((err) => {
        host.log.warn('WeChat silent group chatter failed', { error: err instanceof Error ? err.message : String(err) });
      });
    }, 5 * 60_000);
    this.silentChatterTimer.unref();
    void this.syncWorkspaceStickers().catch((err) => {
      host.log.warn('WeChat workspace sticker sync failed', { error: err instanceof Error ? err.message : String(err) });
    });
    this.inbound.start();
    void this.transport.getStatus().then(status => this.policy.setSelfAccount(status.managedAccountId)).catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.host = null;
    if (this.followUpTimer) clearInterval(this.followUpTimer);
    this.followUpTimer = null;
    if (this.stickerSyncTimer) clearInterval(this.stickerSyncTimer);
    this.stickerSyncTimer = null;
    if (this.silentChatterTimer) clearInterval(this.silentChatterTimer);
    this.silentChatterTimer = null;
    for (const timer of this.replyTimers.values()) clearTimeout(timer);
    this.replyTimers.clear();
    this.reactiveChats.clear();
    this.batcher.clearAll();
    this.engagedBatcher.clearAll();
    this.observeTails.clear();
    this.capturedLoopSegments.clear();
    this.activeSocialChats.clear();
    this.pendingSocialTurns.clear();
    this.visualCache.clear();
    this.inFlightVisuals.clear();
    this.lastDirectMentionSeq.clear();
    this.lastDirectMentionAt.clear();
    await this.inbound.stop();
    await this.transport.close();
    this.stickerVault?.close();
    this.socialStore?.close();
  }

  tools(): ToolDef[] {
    const decls = this.opts.readConfig().policy.outboundVoiceEnabled
      ? [...WECHAT_TOOL_DECLS, WECHAT_OUTBOUND_VOICE_TOOL_DECL]
      : WECHAT_TOOL_DECLS;
    return decls.map((decl) => ({
      ...decl,
      handler: (args, ctx) => this.run(decl.name, args, ctx),
    }));
  }

  private latestOwnerInboundCursor(): number | null {
    if (!this.host) return null;
    const latestDesktop = [...this.host.store.range({ source: 'desktop-pet', limit: 6 })].reverse()
      .find((event) => ['desktop-pet.message', 'desktop-pet.speech', 'desktop-pet.answer'].includes(event.type));
    const latestWeChat = [...this.host.store.range({ source: 'wechat', limit: 12 })].reverse()
      .find((event) => event.type === 'wechat.message' && event.meta?.canTriggerLocalWrite === true);
    const cursors = [latestDesktop?.cursor, latestWeChat?.cursor]
      .filter((c): c is number => typeof c === 'number' && Number.isFinite(c));
    return cursors.length > 0 ? Math.max(...cursors) : null;
  }

  private async run(tool: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    if (ctx.signal?.aborted) {
      return { text: '[wechat] aborted', failed: true };
    }
    try {
      if (tool === 'wechat_status') {
        const status = await this.transport.getStatus();
        const snap = this.policy.snapshot();
        const proactiveSnap = this.proactive.snapshot();
        const compactDoctor = summarizeWeChatDoctorRaw(status.doctorRaw, 800);
        return {
          text: serializeBoundedWeChatJson({
            installed: status.installed,
            cliPath: status.cliPath,
            readMcpPath: status.readMcpPath,
            sendMcpPath: status.sendMcpPath,
            replicaBundleId: status.replicaBundleId,
            managedAccountId: status.managedAccountId,
            doctorSummary: status.doctorSummary,
            queryReady: status.queryReady, submissionReady: status.submissionReady,
            deliveryVerified: status.deliveryVerified, sendBackend: status.sendBackend,
            permissionRequired: status.permissionRequired,
            rateLimitsEnabled: snap.rateLimitsEnabled,
            coldGroupGuardEnabled: Boolean(proactiveSnap.coldGroupGuardEnabled),
            ...(compactDoctor ? { doctor: compactDoctor } : {}),
            inbound: this.inbound.status(),
            policy: {
              ownerIds: snap.ownerIds,
              allowedPrivateUsers: snap.allowedPrivateUsers,
              allowedGroupChats: snap.allowedGroupChats,
              requireGroupMention: snap.requireGroupMention,
              rateLimitsEnabled: snap.rateLimitsEnabled,
              maxMessagesPerMinute: snap.maxMessagesPerMinute,
              sendDelayMs: snap.sendDelayMs,
              requireSendApproval: snap.requireSendApproval,
              outboundVoiceEnabled: snap.outboundVoiceEnabled,
              mutedChats: this.policy.listMutedChats(),
              rateLimit: this.policy.rateLimitSnapshot(),
            },
            proactive: proactiveSnap,
            recentOpsLessons: this.recallOpsLessons(3),
            socialGrowthDigest: this.getDesensitizedGrowthDigest(24),
          }, MAX_WECHAT_RECEIPT_CHARS),
        };
      }

      if (tool === 'wechat_sessions') {
        const limit = clampInt(args.limit, 1, 50, 20);
        const res = await this.transport.listSessions(limit);
        return res.isError ? { text: res.text, failed: true } : { text: res.text };
      }

      if (tool === 'wechat_contacts') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        const limit = clampInt(args.limit, 1, 50, 30);
        const res = await this.transport.listContacts(query, limit);
        if (res.isError) return { text: res.text, failed: true };
        return { text: normalizeWeChatEmptyResult(res.text, 'contacts', query) };
      }

      if (tool === 'wechat_history') {
        const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
        if (!chatId) return { text: '[wechat] missing required parameter: chat_id', failed: true };
        const limit = clampInt(args.limit, 1, 50, 20);
        const includeImages = args.include_images === true;
        const res = await this.transport.getHistory(chatId, limit, includeImages);
        if (res.isError) return { text: res.text, failed: true };
        const unuploadedIds = findUnuploadedSelfMediaLocalIds(res.text);
        const outcome = formatWeChatMediaOutcome(res.text, `hist_${chatId.slice(0, 16)}`, undefined, {
          maxTextChars: unuploadedIds.length > 0 ? 7_100 : MAX_WECHAT_RECEIPT_CHARS,
          compactHistory: true,
        });
        if (unuploadedIds.length > 0) {
          return {
            ...outcome,
            text: `${outcome.text}\n[媒体送达告警]: 检测到本人发送的图片/媒体记录存在 server_id=0（local_id=${unuploadedIds.join(',')}），说明微信副本仅写入了本地草稿、CDN 上传未完成，对方实际并未收到！请如实告知主人，切勿声称已送达。`,
          };
        }
        return outcome;
      }

      if (tool === 'wechat_search') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) return { text: '[wechat] missing required parameter: query', failed: true };
        const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
        const limit = clampInt(args.limit, 1, 50, 20);
        const res = await this.transport.searchMessages(query, chatId, limit, false);
        if (res.isError) return { text: res.text, failed: true };
        return { text: normalizeWeChatEmptyResult(res.text, 'messages', query, chatId || undefined) };
      }

      if (tool === 'wechat_get_image') {
        const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
        if (!chatId) return { text: '[wechat] missing required parameter: chat_id', failed: true };
        const serverId = typeof args.server_id === 'string' ? args.server_id.trim() : '';
        const cacheKey = serverId ? this.visualKey(chatId, serverId) : '';
        const cached = cacheKey ? this.visualCache.get(cacheKey) : undefined;
        let baseOutcome: ToolOutcome;
        let savedPath = cached?.filePath ?? '';
        let mimeType = cached?.format === 'png'
          ? 'image/png'
          : cached?.format === 'webp'
            ? 'image/webp'
            : cached?.format === 'gif'
              ? 'image/gif'
              : cached?.format === 'jpg'
                ? 'image/jpeg'
                : '';
        if (cached) {
          baseOutcome = cached.outcome;
        } else {
          const res = await this.transport.getImage({
            chatId,
            ...(serverId ? { serverId } : {}),
            ...(args.local_id !== undefined && String(args.local_id).trim() ? { localId: String(args.local_id).trim() } : {}),
            ...(typeof args.md5 === 'string' && args.md5.trim() ? { md5: args.md5.trim() } : {}),
            ...(typeof args.image_ref === 'string' && args.image_ref.trim() ? { imageRef: args.image_ref.trim() } : {}),
          });
          if (res.isError) return { text: res.text, failed: true };
          baseOutcome = formatWeChatMediaOutcome(res.text, serverId || 'img', this.opts.socialDataDir ? join(this.opts.socialDataDir, 'media-cache') : undefined);
          try {
            const parsedOutcome = JSON.parse(baseOutcome.text) as { content?: Array<{ savedPath?: string; mimeType?: string }> };
            const hit = parsedOutcome.content?.find((item) => item?.savedPath && item?.mimeType?.startsWith('image/'));
            if (hit?.savedPath) savedPath = hit.savedPath;
            if (hit?.mimeType) mimeType = hit.mimeType;
          } catch { /* non-JSON outcome falls through */ }
        }

        // Enrich outcome text with read-only Vision Sidecar detail + OCR so text-only primary models
        // (`multimodal: false`) still receive rich visual details when calling `wechat_get_image`.
        let visualDescription = cached?.detailedCaption || '';
        const visionEndpoint = this.opts.getVisionEndpoint?.() ?? null;
        if (!visualDescription && savedPath && visionEndpoint && mimeType !== 'image/gif') {
          const described = await describeImageWithVisionEndpoint({
            filePath: savedPath,
            mimeType: mimeType || undefined,
            purpose: 'photo',
            detail: true,
            endpoint: visionEndpoint,
          }).catch(() => null);
          if (described?.caption) {
            visualDescription = described.caption;
            if (cached) cached.detailedCaption = described.caption;
          }
        }
        if (!visualDescription && cached?.caption) visualDescription = cached.caption;
        const ocrText = cached?.ocrText || (savedPath ? await extractLocalImageOcr(savedPath).catch(() => '') : '');
        if (!visualDescription && !ocrText) return baseOutcome;
        try {
          const parsedOutcome = JSON.parse(baseOutcome.text) as Record<string, unknown>;
          if (parsedOutcome && typeof parsedOutcome === 'object' && !Array.isArray(parsedOutcome)) {
            return {
              ...baseOutcome,
              text: JSON.stringify({
                ...parsedOutcome,
                ...(visualDescription ? { visual_description: visualDescription } : {}),
                ...(ocrText ? { ocr_text: ocrText } : {}),
              }, null, 2),
            };
          }
        } catch { /* append plain text below */ }
        return {
          ...baseOutcome,
          text: [
            baseOutcome.text,
            ...(visualDescription ? [`[图片画面细节]: ${visualDescription}`] : []),
            ...(ocrText ? [`[图片自动识别文字]: ${ocrText}`] : []),
          ].join('\n'),
        };
      }

      if (tool === 'wechat_transcribe_audio') {
        const serverId = typeof args.server_id === 'string' ? args.server_id.trim() : '';
        if (!serverId) return { text: '[wechat] missing required parameter: server_id', failed: true };
        const language = typeof args.language === 'string' && args.language.trim() ? args.language.trim() : 'zh';
        const tr = await this.transport.transcribeAudio(serverId, language);
        if (!tr.ok) {
          return { text: `[wechat] audio transcribe failed (${tr.failureReason ?? 'transport'}): ${tr.rawText}`, failed: true };
        }
        return {
          text: JSON.stringify({
            ok: true,
            server_id: serverId,
            language,
            transcript: tr.transcript,
          }, null, 2),
        };
      }

      if (tool === 'wechat_mute') {
        const action = typeof args.action === 'string' ? args.action.trim() : 'status';
        const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
        if (action === 'status') {
          return { text: JSON.stringify({ mutedChats: this.policy.listMutedChats() }, null, 2) };
        }
        if (!chatId) return { text: '[wechat] wechat_mute requires chat_id for mute/unmute', failed: true };
        if (action === 'mute') {
          const minutes = typeof args.minutes === 'number' && Number.isFinite(args.minutes) ? args.minutes : undefined;
          const until = this.policy.muteChat(chatId, minutes);
          const dropped = this.batcher.clearChat(chatId);
          this.cancelPendingChat(chatId);
          this.consecutiveHumanTurnsByChat.set(chatId, 0);
          this.opts.onEpisodicSignal?.({
            kind: 'wechat_mute',
            surface: 'wechat',
            rawContext: 'wechat_mute_tool',
            xiLastUtterance: this.lastXiReplyByChat.get(chatId)?.text,
          });
          return {
            text: JSON.stringify({
              ok: true,
              action: 'mute',
              chat_id: chatId,
              mutedUntil: new Date(until).toISOString(),
              droppedPendingBatchCount: dropped,
            }, null, 2),
          };
        }
        if (action === 'unmute') {
          const removed = this.policy.unmuteChat(chatId);
          return { text: JSON.stringify({ ok: true, action: 'unmute', chat_id: chatId, wasMuted: removed }, null, 2) };
        }
        return { text: `[wechat] unknown mute action: ${action}`, failed: true };
      }

      if (tool === 'wechat_whitelist') {
        if (ctx.role !== 'main' && ctx.sessionId !== 'main') {
          return { text: '[wechat] wechat_whitelist is restricted to the owner main session.', failed: true };
        }
        const action = typeof args.action === 'string' ? args.action.trim() : 'list';
        const currentGroups = [...this.policy.snapshot().allowedGroupChats];
        if (action === 'list') {
          return {
            text: JSON.stringify({
              ok: true,
              action: 'list',
              allowedGroupChats: currentGroups,
            }, null, 2),
          };
        }
        const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
        const groupName = typeof args.group_name === 'string' ? args.group_name.trim().slice(0, 80) : '';
        if (!chatId || !/^[A-Za-z0-9_-]{3,64}@chatroom$/.test(chatId)) {
          return {
            text: '[wechat] wechat_whitelist requires a valid exact `@chatroom` chat_id (resolve via wechat_sessions or wechat_contacts first).',
            failed: true,
          };
        }
        if (!this.opts.persistAllowedGroups) {
          return { text: '[wechat] whitelist persistence is not configured in this runtime.', failed: true };
        }
        if (action === 'add_group') {
          const sessionsRes = await this.transport.listSessions(50);
          let verified = !sessionsRes.isError && sessionsRes.text.includes(chatId);
          if (!verified) {
            const contactsRes = await this.transport.listContacts(chatId, 30);
            verified = !contactsRes.isError && contactsRes.text.includes(chatId);
          }
          if (!verified) {
            return {
              text: `[wechat] group ${chatId} was not found in the isolated WeChat replica sessions/contacts; verify Xi has joined this group via wechat_sessions first.`,
              failed: true,
            };
          }
          const alreadyPresent = currentGroups.includes(chatId);
          const nextGroups = alreadyPresent ? currentGroups : [...currentGroups, chatId];
          this.opts.persistAllowedGroups(nextGroups.join(','));
          this.host?.log.info('WeChat group added to whitelist by owner instruction', {
            chatId,
            ...(groupName ? { groupName } : {}),
            alreadyPresent,
            totalGroups: nextGroups.length,
          });
          return {
            text: JSON.stringify({
              ok: true,
              action: 'add_group',
              chat_id: chatId,
              ...(groupName ? { group_name: groupName } : {}),
              alreadyPresent,
              allowedGroupChats: nextGroups,
              hotReloaded: true,
            }, null, 2),
          };
        }
        if (action === 'remove_group') {
          const nextGroups = currentGroups.filter((id) => id !== chatId);
          const removed = nextGroups.length !== currentGroups.length;
          if (removed) {
            this.opts.persistAllowedGroups(nextGroups.join(','));
            this.cancelPendingChat(chatId);
            this.host?.log.info('WeChat group removed from whitelist by owner instruction', {
              chatId,
              ...(groupName ? { groupName } : {}),
              totalGroups: nextGroups.length,
            });
          }
          return {
            text: JSON.stringify({
              ok: true,
              action: 'remove_group',
              chat_id: chatId,
              removed,
              allowedGroupChats: nextGroups,
              hotReloaded: true,
            }, null, 2),
          };
        }
        return { text: `[wechat] unsupported wechat_whitelist action: ${action}`, failed: true };
      }

      if (tool === 'wechat_sticker_manage') {
        if (ctx.role !== 'main' && ctx.sessionId !== 'main') {
          return { text: '[wechat] wechat_sticker_manage is restricted to the owner main session.', failed: true };
        }
        if (!this.stickerVault || !this.opts.socialDataDir) {
          return { text: '[wechat] StickerVault is not initialized.', failed: true };
        }
        const homeDir = dirname(this.opts.socialDataDir);
        const action = typeof args.action === 'string' ? args.action.trim() : 'status';
        if (action === 'status') {
          return { text: JSON.stringify(this.stickerVault.getInventorySummary(homeDir), null, 2) };
        }
        if (action === 'sync') {
          const report = await this.syncWorkspaceStickers();
          return { text: JSON.stringify({ ok: true, action: 'sync', ...report, inventory: this.stickerVault.getInventorySummary(homeDir) }, null, 2) };
        }
        if (action === 'delete') {
          const id = typeof args.sticker_id === 'string' ? args.sticker_id.trim() : '';
          if (!id) return { text: '[wechat] wechat_sticker_manage(action="delete") requires sticker_id.', failed: true };
          const removed = this.stickerVault.deleteStickerById(id);
          return { text: JSON.stringify({ ok: true, action: 'delete', sticker_id: id, removed }, null, 2) };
        }
        if (action === 'archive_folder') {
          const folderPrefix = typeof args.folder_prefix === 'string' ? args.folder_prefix.trim() : '';
          if (!folderPrefix) return { text: '[wechat] wechat_sticker_manage(action="archive_folder") requires folder_prefix (e.g. "general/duck").', failed: true };
          try {
            const archived = this.stickerVault.archiveFolder(homeDir, folderPrefix);
            return { text: JSON.stringify({ ok: true, action: 'archive_folder', folder_prefix: folderPrefix, ...archived, remainingTotal: this.stickerVault.count() }, null, 2) };
          } catch (err) {
            return { text: `[wechat] archive_folder failed: ${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        }
        if (action === 'import_file') {
          const rawPath = typeof args.file_path === 'string' ? args.file_path.trim() : '';
          if (!rawPath || !isAbsolute(rawPath) || !existsSync(rawPath)) {
            return { text: '[wechat] import_file requires an existing absolute file_path inside workspace/stickers/global/.', failed: true };
          }
          const globalRoot = join(homeDir, 'workspace', 'stickers', 'global');
          mkdirSync(globalRoot, { recursive: true });
          const resolvedGlobal = realpathSync(globalRoot);
          const resolvedFile = realpathSync(rawPath);
          if (!resolvedFile.startsWith(resolvedGlobal + sep)) {
            return { text: '[wechat] import_file path must be inside workspace/stickers/global/.', failed: true };
          }
          const bytes = readFileSync(resolvedFile);
          const format = detectStickerFormat(bytes);
          if (!format) {
            return { text: '[wechat] import_file only accepts valid static PNG/JPG/WebP images (<= 10 MB; GIF unsupported).', failed: true };
          }
          const ocrText = await extractLocalImageOcr(resolvedFile);
          const visionEndpoint = this.opts.getVisionEndpoint?.() ?? null;
          const described = visionEndpoint
            ? await describeImageWithVisionEndpoint({ filePath: resolvedFile, purpose: 'sticker', endpoint: visionEndpoint }).catch(() => null)
            : null;
          const explicitTags = Array.isArray(args.emotion_tags)
            ? args.emotion_tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
            : [];
          const emotionTags = explicitTags.length > 0 ? explicitTags : (described?.emotionTags ?? []);
          const usageRule = (typeof args.usage_rule === 'string' && args.usage_rule.trim())
            ? args.usage_rule.trim()
            : (described?.usageRule || (ocrText ? `图字「${ocrText.slice(0, 24)}」适用轻松互动` : '日常轻松斗图'));
          const avoidWhen = (typeof args.avoid_when === 'string' && args.avoid_when.trim())
            ? args.avoid_when.trim()
            : (described?.avoidWhen || '严肃或对方难过时');
          const visualVibe = described?.caption || (ocrText ? `带字表情包「${ocrText.slice(0, 32)}」` : '新款表情包');
          const rec = this.stickerVault.upsertSticker({
            filePath: resolvedFile,
            format,
            scope: 'global',
            pinned: true,
            ocrText: ocrText || described?.ocrText || undefined,
            visualVibe,
            emotionTags: emotionTags.length ? emotionTags : ['日常', '轻松'],
            usageRule,
            avoidWhen,
            toneLevel: described?.toneLevel ?? 'mild',
          });
          return { text: JSON.stringify({ ok: true, action: 'import_file', sticker: rec }, null, 2) };
        }
        return { text: `[wechat] unsupported wechat_sticker_manage action: ${action}`, failed: true };
      }

      if (tool === 'wechat_proactive_check') {
        const target = typeof args.target === 'string' ? args.target.trim() : 'owner';
        const dueFollowUps = (this.socialStore?.listDueFollowUps() ?? []).filter(item => !item.sourceDocumentId || this.opts.socialSourceVisible?.(item.sourceDocumentId) !== false);
        if (target === 'owner') {
          const owner = this.policy.snapshot().ownerIds.find(id => this.policy.snapshot().allowedPrivateUsers.includes(id));
          const verdict = owner ? this.privateProactiveVerdict(owner) : { allowed: false, reason: 'No allowed owner private chat.' };
          return {
            text: JSON.stringify({
              target: 'owner',
              ...verdict,
              dueFollowUps,
              presenceHint: this.opts.getPresenceHint?.() ?? null,
              state: this.proactive.snapshot(),
              ownerState: owner ? this.proactive.state(owner) : null,
              openLoops: owner ? this.socialStore?.listOpenLoops(owner, Date.now(), this.opts.socialSourceVisible) ?? [] : [],
            }, null, 2),
          };
        }
        const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
        if (!chatId) return { text: '[wechat] wechat_proactive_check(target="group") requires chat_id', failed: true };
        const buf = this.groupContextBuffers.get(chatId) ?? [];
        const verdict = this.proactive.evaluateGroupIcebreaker(chatId, buf);
        const coldGroupGuardEnabled = this.opts.readConfig().proactive.coldGroupGuardEnabled !== false;
        return {
          text: JSON.stringify({
            target: 'group',
            chat_id: chatId,
            coldGroupGuardEnabled,
            bufferedMessages: buf.length,
            dueFollowUps: (this.socialStore?.listDueFollowUps(Date.now(), chatId) ?? []).filter(item => !item.sourceDocumentId || this.opts.socialSourceVisible?.(item.sourceDocumentId) !== false),
            openLoops: this.socialStore?.listOpenLoops(chatId, Date.now(), this.opts.socialSourceVisible) ?? [],
            groupMemes: this.stickerVault?.summarizeGroupMemes(chatId, 5, this.opts.socialSourceVisible) ?? [],
            ...verdict,
          }, null, 2),
        };
      }

      if (tool === 'wechat_sticker_search') {
        const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
        const intent = typeof args.intent === 'string' ? args.intent.trim() : '';
        if (!chatId || !intent) {
          return { text: '[wechat] wechat_sticker_search requires non-empty chat_id and intent', failed: true };
        }
        const limit = clampInt(args.limit, 1, 5, 3);
        const candidates = this.stickerVault?.recallForIntent(intent, chatId, { limit, intentMode: classifyWeChatIntent((this.groupContextBuffers.get(chatId) ?? []).slice(-6).map(m => m.text).join('\n')), familiarity: this.socialStore?.getProfile(chatId, chatId)?.tier ?? 'stranger', sourceVisible: this.opts.socialSourceVisible }) ?? [];
        return {
          text: JSON.stringify({
            chat_id: chatId,
            intent,
            count: candidates.length,
            candidates: candidates.map((c) => ({
              id: c.id,
              file_path: c.file_path,
              format: c.format,
              ocr_text: c.ocr_text,
              visual_vibe: c.visual_vibe,
              emotion_tags: c.emotion_tags,
              usage_rule: c.usage_rule,
              scope: c.scope,
              use_count: c.use_count,
            })),
            ...(candidates.length === 0 ? { hint: 'No eligible stickers available in this chat scope (or all matches are within 24h cooldown). Reply with text instead.' } : {}),
          }, null, 2),
        };
      }

      const turnBase = ctx.generationToken ? `${ctx.sessionId ?? ctx.role}:${ctx.generationToken}`
        : ctx.round !== undefined ? `${ctx.sessionId ?? ctx.role}:round:${ctx.round}` : undefined;
      const latestTriggerCursor = this.latestOwnerInboundCursor();
      const turnId = turnBase
        ? (latestTriggerCursor !== null ? `${turnBase}:ev:${latestTriggerCursor}` : turnBase)
        : undefined;
      if (tool === 'wechat_send') {
        const rawText = typeof args.text === 'string' ? sanitizeWeChatPlainText(args.text) : '';
        const explicitImagePath = typeof args.image_path === 'string' ? args.image_path.trim() : '';
        const explicitStickerIntent = typeof args.sticker_intent === 'string' ? args.sticker_intent.trim() : '';
        const explicitFilePath = typeof args.file_path === 'string' ? args.file_path.trim() : '';
        const policySnap = this.policy.snapshot();
        const wechatCfg = this.opts.readConfig();
        const targetChatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';

        // Cancel any pending SSE proactive chime-in for this chat so main-session sends never interleave with SSE chatter
        if (targetChatId) {
          const pendingProactive = this.replyTimers.get(`${targetChatId}:proactive`);
          if (pendingProactive) {
            clearTimeout(pendingProactive);
            this.replyTimers.delete(`${targetChatId}:proactive`);
          }
        }

        if (explicitFilePath && (rawText || explicitImagePath || explicitStickerIntent)) {
          return { text: '[wechat] file_path cannot be combined with text/image_path/sticker_intent.', failed: true };
        }

        const canTransformPlainText = Boolean(rawText)
          && !explicitFilePath
          && !(Array.isArray(args.mentions) && args.mentions.length > 0)
          && !args.follow_up_id
          && !policySnap.requireSendApproval;

        const reactive = targetChatId ? this.reactiveChats.get(targetChatId) : undefined;
        const activeReactive = reactive && reactive.until > Date.now() ? reactive : undefined;

        let effectiveText = rawText;
        const ownerFeedback = this.styleFeedback?.snapshot();
        const ownerBanned = [...(wechatCfg.bannedPhrases ?? []), ...(ownerFeedback?.bannedPhrases ?? [])];
        if (canTransformPlainText && wechatCfg.styleRewriteMode !== 'off' && wechatCfg.localStyleModelUrl) {
          const rewriteOutcome = await rewriteWeChatStyleWithLocalRouter({
            draftText: rawText,
            baseUrl: wechatCfg.localStyleModelUrl,
            model: wechatCfg.localStyleModelName || 'local-wechat-rewriter',
            mode: wechatCfg.styleRewriteMode,
            intentMode: activeReactive?.intentMode,
            lastUserText: activeReactive?.lastText,
            extraBanned: ownerBanned,
            audit: { enabled: wechatCfg.styleRewriteAuditLog === true, channel: 'wechat_dm', turnId },
          });
          if (rewriteOutcome.rewritten) {
            effectiveText = rewriteOutcome.text;
            this.host?.log.info('WeChat owner DM style-rewritten by local router', {
              chatId: targetChatId,
              model: wechatCfg.localStyleModelName || 'local-wechat-rewriter',
              latencyMs: rewriteOutcome.latencyMs,
              draftChars: rawText.length,
              rewrittenChars: effectiveText.length,
            });
          } else if (rewriteOutcome.route === 'fallback') {
            effectiveText = rewriteOutcome.text;
            this.host?.log.warn('Local WeChat owner DM style rewriter fell back to cloud draft', {
              chatId: targetChatId,
              model: wechatCfg.localStyleModelName || 'local-wechat-rewriter',
              channel: 'wechat_dm',
              reason: rewriteOutcome.reason,
              latencyMs: rewriteOutcome.latencyMs,
              timeoutMs: rewriteOutcome.timeoutMs,
              draftChars: rewriteOutcome.draftChars ?? rawText.length,
            });
          }
        }
        if (canTransformPlainText && effectiveText) {
          effectiveText = sanitizeBannedWeChatPhrases(effectiveText, ownerBanned);
        }

        // Resolve optional paired sticker (explicit image_path, explicit sticker_intent, or Stage-2 text-first auto-pairing)
        let pairedImagePath = (rawText && explicitImagePath) ? explicitImagePath : '';
        if (rawText && !pairedImagePath && !explicitFilePath && this.stickerVault && targetChatId) {
          const isOwnerChat = this.policy.resolveSenderRole(targetChatId, targetChatId) === 'owner';
          const familiarity = isOwnerChat ? 'close' : (this.socialStore?.getProfile(targetChatId, targetChatId)?.tier ?? 'acquaintance');
          const intentMode = activeReactive?.intentMode ?? classifyWeChatIntent(effectiveText);
          if (explicitStickerIntent && intentMode !== 'serious') {
            const hit = this.stickerVault.recallForIntent(explicitStickerIntent, targetChatId, {
              limit: 3, intentMode, familiarity, sourceVisible: this.opts.socialSourceVisible,
            })[0];
            if (hit) pairedImagePath = hit.file_path;
          } else if (
            !explicitStickerIntent
            && wechatCfg.autoStickerPairingEnabled
            && canTransformPlainText
            && intentMode !== 'serious'
          ) {
            const paired = await selectPairedStickerForReply({
              vault: this.stickerVault,
              replyText: effectiveText,
              contextText: activeReactive?.lastText,
              chatId: targetChatId,
              intentMode,
              familiarity,
              sourceVisible: this.opts.socialSourceVisible,
              judgeEndpoint: this.opts.getVisionEndpoint?.() ?? null,
              localStyleModelUrl: wechatCfg.localStyleModelUrl,
              localStyleModelName: wechatCfg.localStyleModelName,
            }).catch(() => null);
            if (paired) pairedImagePath = paired.file_path;
          }
        }

        const bubbleSplitCap = policySnap.maxBubblesPerTurn > 0 ? policySnap.maxBubblesPerTurn : DEFAULT_WECHAT_POLICY.maxBubblesPerTurn;
        const segments = rawText
          ? (canTransformPlainText ? splitOutboundBubbles(effectiveText, bubbleSplitCap) : [effectiveText])
          : [];

        // Standalone non-text dispatch (image_path or file_path only)
        if (segments.length === 0) {
          if (!explicitImagePath && !explicitFilePath && explicitStickerIntent && this.stickerVault && targetChatId) {
            const isOwnerChat = this.policy.resolveSenderRole(targetChatId, targetChatId) === 'owner';
            const hit = this.stickerVault.recallForIntent(explicitStickerIntent, targetChatId, {
              limit: 3, familiarity: isOwnerChat ? 'close' : 'acquaintance', sourceVisible: this.opts.socialSourceVisible,
            })[0];
            if (!hit) return { text: `[wechat] no matching sticker found for intent="${explicitStickerIntent}"`, failed: true };
            return await this.policy.withChatTurnLock(targetChatId, () =>
              this.handleSend({ ...args, image_path: hit.file_path, sticker_intent: undefined }, ctx.signal, undefined, undefined, { turnId }));
          }
          return await this.policy.withChatTurnLock(targetChatId, () =>
            this.handleSend(args, ctx.signal, undefined, undefined, { turnId }));
        }

        // Atomic multi-bubble (+ optional paired sticker) send under per-chat turn lock
        return await this.policy.withChatTurnLock(targetChatId, async () => {
          const sendStartedAt = Date.now();
          const initialInboundAt = targetChatId ? (this.lastInboundAtByChat.get(targetChatId) ?? 0) : 0;
          const initialRevision = targetChatId ? this.policy.chatRevision(targetChatId) : 0;
          const interruptedByNewerInbound = (): boolean => {
            if (!targetChatId) return false;
            if (this.policy.isChatMuted(targetChatId)) return true;
            if (this.policy.chatRevision(targetChatId) !== initialRevision) return true;
            const latestInboundAt = this.lastInboundAtByChat.get(targetChatId) ?? 0;
            return latestInboundAt > Math.max(initialInboundAt, sendStartedAt);
          };

          const outcomes: Array<ToolOutcome & { submission?: 'submitted' | 'unknown' }> = [];
          let interrupted = false;
          for (let i = 0; i < segments.length; i += 1) {
            if (i > 0 && interruptedByNewerInbound()) {
              interrupted = true;
              break;
            }
            const bubbleArgs: Record<string, unknown> = {
              ...args,
              text: segments[i],
              image_path: undefined,
              sticker_intent: undefined,
              ...(i > 0 ? { used_open_loop_ids: undefined } : {}),
            };
            const res = await this.handleSend(bubbleArgs, ctx.signal, undefined, undefined, { turnId });
            outcomes.push(res);
            if (res.failed) return res;
            if (res.text.includes('status_unknown') && res.submission !== 'submitted') return res;
          }
          let stickerSent = false;
          if (pairedImagePath && !interrupted && !interruptedByNewerInbound()) {
            const stickerRes = await this.handleSend(
              { chat_id: targetChatId, image_path: pairedImagePath },
              ctx.signal,
              undefined,
              undefined,
              { turnId },
            );
            if (!stickerRes.failed && (!stickerRes.text.includes('status_unknown') || stickerRes.submission === 'submitted')) {
              stickerSent = true;
            }
          }
          if (effectiveText) {
            try { this.opts.onOutboundReplySent?.(effectiveText); } catch { /* best-effort */ }
          }
          if (effectiveText && targetChatId && !targetChatId.endsWith('@chatroom') && this.policy.resolveSenderRole(targetChatId, targetChatId) === 'owner') {
            try { this.opts.onOwnerDmSent?.(effectiveText); } catch { /* best-effort */ }
          }
          const last = outcomes[outcomes.length - 1]!;
          if (outcomes.length === 1 && !stickerSent && !interrupted) return last;
          return {
            ...last,
            text: `${last.text}\n[bubbles_sent=${outcomes.length}${stickerSent ? ',paired_sticker=1' : ''}${interrupted ? ',interrupted_by_newer_inbound=1' : ''}]`,
          };
        });
      }

      if (tool === 'wechat_send_voice') {
        return await this.handleSendVoice(args, ctx.signal, turnId);
      }

      return { text: `[wechat] unknown tool: ${tool}`, failed: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { text: `[wechat] operation failed: ${msg}`, failed: true };
    }
  }

  private async handleSendVoice(args: Record<string, unknown>, signal?: AbortSignal, turnId?: string): Promise<ToolOutcome> {
    if (!this.opts.readConfig().policy.outboundVoiceEnabled) {
      return {
        text: '[wechat] CAPABILITY-GAP: outbound voice is disabled (listen-only policy) until transport supports native SILK voice bubbles. Reply with text or an image/sticker instead.',
        failed: true,
      };
    }
    const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
    const script = typeof args.text === 'string' ? args.text.trim() : '';
    const voice = typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : undefined;
    if (!chatId || !script) {
      return { text: '[wechat] wechat_send_voice requires non-empty chat_id and text', failed: true };
    }

    const permitted = this.policy.checkOutbound(chatId, Date.now(), false);
    if (!this.opts.readConfig().enabled || !permitted.allowed) return { text: `[wechat] voice send blocked: ${permitted.reason ?? 'disabled'}`, failed: true };
    const readiness = await this.transport.getStatus();
    if (readiness.submissionReady === false) return { text: '[wechat] voice not synthesized: outbound submission is temporarily unavailable.', failed: true };
    if (!readiness.managedAccountId) return { text: '[wechat] voice not synthesized: active account identity is not verified.', failed: true };
    if (readiness.permissionRequired) return { text: '[wechat] needs_permissions: voice was not synthesized because outbound transport requires system authorization.', failed: true };
    if (signal?.aborted) return { text: '[wechat] voice send cancelled', failed: true };
    const cfg = this.opts.readConfig();
    const synth = await this.transport.synthesizeVoice(script, {
      ttsBaseUrl: cfg.ttsBaseUrl,
      voice: voice ?? cfg.ttsVoice,
      model: cfg.ttsModel,
    });
    if (!synth.ok || !synth.audioPath) {
      return { text: `[wechat] voice synthesis failed: ${synth.error ?? 'unknown error'}`, failed: true };
    }

    const sendRes = await this.handleSend({
      chat_id: chatId,
      file_path: synth.audioPath,
      _voicePreviewText: `[语音消息 · E12(${voice ?? cfg.ttsVoice}) · ${synth.format ?? 'wav'}] ${script}`,
      _mediaKind: 'voice',
    }, signal, undefined, undefined, { turnId });
    if (sendRes.failed || sendRes.text.includes('status_unknown')) return sendRes;
    return {
      text: `${sendRes.text}\n[voice_delivery] format=${synth.format ?? 'wav'} path=${synth.audioPath} mode=audio-attachment (底层 wechat-send-mcp 暂不支持原生 SILK 气泡，已通过曦的 E12 语音文件直发，微信端可直接点击播放)`,
    };
  }

  private async handleSend(args: Record<string, unknown>, signal?: AbortSignal, current?: () => boolean, proactive?: boolean,
    dispatch: { turnId?: string; assertFresh?: () => void; followUpId?: string; followUpClaimed?: boolean; proactiveRecorded?: boolean } = {}): Promise<ToolOutcome & { submission?: 'submitted' | 'unknown' }> {
    const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
    const text = typeof args.text === 'string' ? sanitizeWeChatPlainText(args.text) : '';
    const usedLoopIds = Array.isArray(args.used_open_loop_ids) ? args.used_open_loop_ids.filter((id): id is string => typeof id === 'string') : [];
    const usedLoops = (this.socialStore?.listOpenLoops(chatId, Date.now(), this.opts.socialSourceVisible) ?? []).filter(loop => usedLoopIds.includes(loop.id));
    const boundFollowUpId = dispatch.followUpId ?? (typeof args.follow_up_id === 'string' ? args.follow_up_id.trim() : undefined);
    const imagePath = typeof args.image_path === 'string' ? args.image_path.trim() : '';
    const filePath = typeof args.file_path === 'string' ? args.file_path.trim() : '';
    const mentions = Array.isArray(args.mentions)
      ? args.mentions.map((m) => String(m ?? '').trim()).filter(Boolean)
      : undefined;
    const previewOverride = typeof args._voicePreviewText === 'string' ? args._voicePreviewText : '';
    const mediaKind: WeChatTargetEvidence['mediaKind'] = args._mediaKind === 'voice'
      ? 'voice'
      : imagePath ? 'image' : filePath ? 'file' : 'text';

    const chosenCount = [Boolean(text), Boolean(imagePath), Boolean(filePath)].filter(Boolean).length;
    if (!chatId || chosenCount !== 1) {
      return {
        text: '[wechat] wechat_send requires chat_id and exactly one of `text`, `image_path`, or `file_path`.',
        failed: true,
      };
    }

    if (imagePath && !existsSync(imagePath)) {
      return { text: `[wechat] image_path does not exist: ${imagePath}`, failed: true };
    }
    if (filePath && !existsSync(filePath)) {
      return { text: `[wechat] file_path does not exist: ${filePath}`, failed: true };
    }

    let mediaDigest = '';
    const mediaPath = imagePath || filePath;
    const validateMedia = () => {
      if (!mediaPath) return '';
      if (!isAbsolute(mediaPath)) throw new WeChatDispatchCancelled('Media path must be absolute');
      const canonical = realpathSync(mediaPath);
      const roots = [...(this.opts.outboundRoots?.() ?? [])];
      if (this.opts.socialDataDir) {
        if (this.stickerVault?.findByFilePath(canonical)) roots.push(join(this.opts.socialDataDir, 'stickers'));
        roots.push(join(this.opts.socialDataDir, 'group-generated'));
      }
      const permitted = roots.some(root => {
        if (!existsSync(root)) return false;
        const rel = relative(realpathSync(root), canonical);
        return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
      });
      if (!permitted || !statSync(canonical).isFile()) throw new WeChatDispatchCancelled('Media path is outside authorized workspace roots');
      if (statSync(canonical).size > 100 * 1024 * 1024) throw new WeChatDispatchCancelled('Media file exceeds 100 MB');
      return createHash('sha256').update(readFileSync(canonical)).digest('hex');
    };
    try { mediaDigest = validateMedia(); }
    catch (error) { return { text: `[wechat] ${String(error)}`, failed: true }; }
    const checkSticker = () => mediaPath && this.stickerVault
      ? this.stickerVault.checkSend(realpathSync(mediaPath), mediaDigest, chatId, Date.now(), this.opts.socialSourceVisible)
      : { allowed: true, sticker: null };
    const stickerCheck = checkSticker();
    if (!stickerCheck.allowed) return { text: `[wechat] ${stickerCheck.reason}`, failed: true };
    const cfg = this.opts.readConfig();
    if (!cfg.enabled) return { text: '[wechat] channel disabled', failed: true };
    if (!isAllowedWeChatReplicaBundle(cfg.replicaBundleId)) {
      return {
        text: `[wechat] blocked: replicaBundleId=${cfg.replicaBundleId} is not allowed (main WeChat is permanently prohibited).`,
        failed: true,
      };
    }

    const policyCheck = this.policy.checkOutbound(chatId, Date.now(), false);
    if (!policyCheck.allowed) {
      return { text: `[wechat] policy blocked: ${policyCheck.reason}`, failed: true };
    }

    const reactive = this.reactiveChats.get(chatId);
    const nowMs = Date.now();
    const latestDesktopOwner = this.host
      ? [...this.host.store.range({ source: 'desktop-pet', limit: 6 })].reverse()
          .find((event) => ['desktop-pet.message', 'desktop-pet.speech', 'desktop-pet.answer'].includes(event.type))
      : undefined;
    const latestWeChatOwner = this.host
      ? [...this.host.store.range({ source: 'wechat', limit: 12 })].reverse()
          .find((event) => event.type === 'wechat.message' && event.meta?.canTriggerLocalWrite === true)
      : undefined;
    const desktopRequest = Boolean(latestDesktopOwner && nowMs - Date.parse(latestDesktopOwner.ts) < 10 * 60_000);
    const wechatOwnerRequest = Boolean(latestWeChatOwner && nowMs - Date.parse(latestWeChatOwner.ts) < 10 * 60_000);
    const ownerRequest = desktopRequest || wechatOwnerRequest;
    const isProactive = proactive ?? Boolean(this.host && !ownerRequest
      && !(reactive && reactive.until > nowMs && reactive.revision === this.policy.chatRevision(chatId)));
    const proactiveVerdict = () => dispatch.proactiveRecorded ? { allowed: !this.proactive.isQuietNow() } : boundFollowUpId
      ? (chatId.endsWith('@chatroom') ? this.proactive.canProactivelyMessageGroup(chatId, new Date(), true) : this.privateProactiveVerdict(chatId, true)) : chatId.endsWith('@chatroom')
      ? this.proactive.evaluateGroupIcebreaker(chatId, this.groupContextBuffers.get(chatId) ?? [])
      : this.privateProactiveVerdict(chatId);
    if (isProactive && !proactiveVerdict().allowed) {
      return { text: '[wechat] proactive outreach blocked by quiet hours or cooldown', failed: true };
    }

    const receipts = this.opts.receipts();
    if (!receipts) {
      return { text: '[wechat] action receipt ledger unavailable; outbound send failed closed.', failed: true };
    }

    const status = await this.transport.getStatus();
    if (!status.installed || (status.sendBackend === 'cli' ? !status.cliPath : !status.sendMcpPath)) {
      return {
        text: `[wechat] wechat-send-mcp is not installed yet. ${status.doctorSummary}`,
        failed: true,
      };
    }

    const accountId = status.managedAccountId?.trim() || '';
    if (!accountId) {
      return {
        text: '[wechat] active account_wxid not found in ~/.wx-rs/<bundle>/config.json; complete wechat-use login/init first.',
        failed: true,
      };
    }

    if (status.submissionReady === false) return { text: '[wechat] outbound submission is temporarily unavailable; inspect wechat_status and the original receipt before retrying.', failed: true };
    if (status.permissionRequired) return { text: '[wechat] needs_permissions: authorize the current wechatd and wechat-bridge binaries, then restart the dedicated daemon.', failed: true };
    const transportSource = status.sendBackend === 'cli' ? 'wechat-use-cli' as const : 'wechat-use-mcp' as const;
    const payloadDesc = previewOverride || (imagePath ? `[image:${imagePath}]` : filePath ? `[file:${filePath}]` : text);
    const senderRole = this.policy.resolveSenderRole(chatId, chatId);
    if (text && senderRole !== 'owner') {
      const privacyCheck = checkOutboundPrivacy(text, { forbidOwnerAddress: chatId.endsWith('@chatroom') });
      if (!privacyCheck.safe) {
        const labels = privacyCheck.violations.map((v) => v.label).join('、');
        this.host?.log.warn('WeChat outbound privacy guard blocked non-owner message', { chatId, violations: privacyCheck.violations.map((v) => v.code) });
        return { text: `[wechat] outbound privacy blocked (${labels}): 禁止向群聊或外部联系人发送个人隐私/凭证信息。`, failed: true };
      }
    }
    const target: WeChatTargetEvidence = {
      surface: 'wechat',
      instanceId: this.instanceId,
      bundleId: status.replicaBundleId,
      accountId,
      chatId,
      senderRole,
      ...(reactive?.msgId ? { msgId: reactive.msgId } : {}),
      mediaKind,
      operation: 'send_message',
      source: transportSource,
    };
    const payloadDigest = hashWeChatPayload(chatId, JSON.stringify([payloadDesc, mediaDigest, mentions ?? [], boundFollowUpId ?? null]));
    const duplicateKey = actionReceiptDuplicateKey('platform-write', target, payloadDigest, chatId);

    if (receipts.hasUnresolved(duplicateKey) || receipts.hasRecentDelivered(duplicateKey, 30 * 60_000)) {
      return {
        text: `[wechat] duplicate/unresolved send blocked for chatId=${chatId}. Inspect wechat_history first instead of resending.`,
        failed: true,
      };
    }

    const taskId = `wechat-send-${randomUUID()}`;
    let receipt;
    try {
      receipt = receipts.begin({
        taskId,
        intent: 'platform-write',
        action: mediaKind === 'voice' ? 'wechat_send_voice' : 'wechat_send',
        risk: 'EXTERNAL_MUTATION',
        target,
        payloadDigest,
        files: [],
        duplicateKey,
      });
      receipts.awaitingApproval(receipt.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { text: `[wechat] could not create send receipt: ${msg}`, failed: true };
    }

    const expectedChange = `send wechat ${mediaKind} to ${chatId} (${payloadDigest.slice(0, 12)})`;
    const policySnap = this.policy.snapshot();
    const auth = await this.opts.gate.requestWeChatStep(
      {
        taskId: receipt.id,
        taskText: `向微信会话 ${chatId} 发送${mediaKind === 'text' ? '消息' : mediaKind}`,
        expectedChange,
        risk: 'EXTERNAL_MUTATION',
        target,
        expiresInMs: 5 * 60_000,
        maxSteps: 1,
        ...(policySnap.requireSendApproval ? {} : { policyRuleId: 'wechat-whitelisted-send' }),
      },
      async () => {
        if (!policySnap.requireSendApproval) {
          return { approved: true, channel: 'durable-rule', ruleId: 'wechat-whitelisted-send' };
        }
        const ok = await this.opts.confirmSend(chatId, payloadDesc, status.replicaBundleId);
        return { approved: ok, channel: 'core-pet-bubble' };
      },
    );

    if (!auth) {
      receipts.finish(receipt.id, 'cancelled', 'WeChat send grant was denied or not approved');
      return { text: `[wechat] send to ${chatId} was cancelled (not approved by ActionGate/user).`, failed: true };
    }

    receipts.acting(receipt.id, auth.grantDigest, auth.approvedAt, auth.expiresAt, Date.now(), {
      channel: auth.approvalChannel,
      ...(policySnap.requireSendApproval ? {} : { ruleId: 'wechat-whitelisted-send' }),
    });

    const sendOpts: WeChatSendOptions = {
      bundleId: status.replicaBundleId,
      requestId: receipt.id,
      backend: status.sendBackend,
      expectedAccount: accountId,
      ...(imagePath ? { imagePath } : {}),
      ...(filePath ? { filePath } : {}),
      ...(mentions && mentions.length > 0 ? { mentions } : {}),
    };

    let result;
    let dispatched = false;
    try {
      result = await this.policy.enqueueOutbound(async () => {
        if (!this.opts.readConfig().enabled || (isProactive && !proactiveVerdict().allowed)
          || validateMedia() !== mediaDigest || !auth.consume(target, expectedChange)) {
          throw new WeChatDispatchCancelled('WeChat authorization or media changed before dispatch');
        }
        dispatch.assertFresh?.();
        if (usedLoops.some(loop => loop.expires_at <= Date.now() || (loop.source_id && this.opts.socialSourceVisible?.(loop.source_id) === false)))
          throw new WeChatDispatchCancelled('Open-loop source is no longer current');
        const sticker = checkSticker();
        if (!sticker.allowed) throw new WeChatDispatchCancelled(sticker.reason);
        if (sticker.sticker && sticker.sticker.tone_level === 'sarcastic') {
          const profiles = (this.groupContextBuffers.get(chatId) ?? []).slice(-6).map(m => this.socialStore?.getProfile(chatId, m.senderId)?.tier ?? 'stranger');
          const tier = chatId.endsWith('@chatroom') ? (profiles.every(t => t === 'close') && profiles.length ? 'close' : profiles.every(t => t !== 'stranger') && profiles.length ? 'acquaintance' : 'stranger')
            : this.socialStore?.getProfile(chatId, chatId)?.tier ?? 'stranger';
          if (tier !== 'close') throw new WeChatDispatchCancelled('Sticker tone exceeds relationship familiarity');
        }
        if (sticker.sticker && (this.groupContextBuffers.get(chatId) ?? [])
          .filter(m => m.timestamp >= Date.now() - 15 * 60_000).slice(-6).some(m => SERIOUS_OR_SENSITIVE_PATTERN.test(m.text))) {
          throw new WeChatDispatchCancelled('Stickers are suppressed during serious or sensitive conversations');
        }
        const followUpId = boundFollowUpId;
        if (followUpId) {
          const item = this.socialStore?.getFollowUp(followUpId);
          if (!item || item.chatId !== chatId || item.dueAt > Date.now()
            || (item.sourceDocumentId && this.opts.socialSourceVisible?.(item.sourceDocumentId) === false)
            || (dispatch.followUpClaimed ? item.status !== 'sending' : !this.socialStore!.claimFollowUp(followUpId))) {
            throw new WeChatDispatchCancelled('Follow-up is unavailable, completed, or belongs to another chat');
          }
          dispatch.followUpId = followUpId;
        }
        this.policy.consumeTurnBubble(dispatch.turnId, Boolean(sticker.sticker));
        dispatched = true;
        let finalSendOpts = sendOpts;
        if (sticker.sticker && sendOpts.imagePath && this.opts.socialDataDir) {
          const resizedPath = await resizeStickerForWeChat(sendOpts.imagePath, join(this.opts.socialDataDir, 'media-cache'), 420);
          if (resizedPath !== sendOpts.imagePath) {
            finalSendOpts = { ...sendOpts, imagePath: resizedPath };
          }
        }
        try {
          const sent = await this.transport.sendMessage(chatId, text, finalSendOpts);
          if (sticker.sticker && (!sent.isError || sent.ambiguous)) this.stickerVault!.markUsed(sticker.sticker.id, chatId);
          return sent;
        } catch (error) {
          if (sticker.sticker) this.stickerVault!.markUsed(sticker.sticker.id, chatId);
          throw error;
        }
      }, 0, { chatId, signal, current, bypassRateLimits: !isProactive });
    } catch (error) {
      auth.revoke();
      if (!dispatched) {
        if (dispatch.followUpId) this.socialStore?.settleFollowUp(dispatch.followUpId, 'pending', Date.now() + 30 * 60_000);
        receipts.finish(receipt.id, 'cancelled', String(error));
        return { text: `[wechat] send cancelled: ${String(error)}`, failed: true };
      }
      if (dispatch.followUpId) this.socialStore?.settleFollowUp(dispatch.followUpId, 'unknown');
      this.handleSendOutcome(false, chatId, String(error), Date.now());
      receipts.complete(receipt.id, { phase: 'unknown', dispatchState: 'unknown', outcome: 'unknown',
        note: 'Transport failed after dispatch began; inspect history before retrying' });
      return { text: '[wechat] status_unknown: transport failed after dispatch; inspect history before retrying.' };
    }
    const now = Date.now();
    const acceptedSubmission = isWeChatSubmissionAccepted(result) || (!result.isError && !result.ambiguous);
    if (acceptedSubmission) for (const loop of usedLoops) this.socialStore?.closeOpenLoop(loop.id, chatId);
    if (isProactive && acceptedSubmission && !dispatch.proactiveRecorded) {
      if (chatId.endsWith('@chatroom')) this.proactive.recordGroupIcebreaker(chatId, new Date(now));
      else this.proactive.recordOwnerProactive(new Date(now), chatId);
      dispatch.proactiveRecorded = true;
    }
    const evidence = {
      source: transportSource,
      status: result.ambiguous ? 'unknown' : result.isError ? 'failed' : 'delivered',
      summary: result.text.slice(0, 200),
      observedAt: now,
    };

    if (result.ambiguous) {
      if (dispatch.followUpId) this.socialStore?.settleFollowUp(dispatch.followUpId, 'unknown');
      // Normal SourceV3 CLI submissions return submitted_unconfirmed (submitted=true) without remote delivery ack.
      // Keep the receipt unknown (never auto-retry), but only count unsubmitted/interrupted ambiguous failures toward the circuit breaker.
      const submittedCleanly = isWeChatSubmissionAccepted(result);
      if (!submittedCleanly) {
        this.handleSendOutcome(false, chatId, result.text, now);
      }
      receipts.complete(receipt.id, {
        phase: 'unknown',
        dispatchState: 'unknown',
        outcome: 'unknown',
        note: `submitted_unconfirmed/unknown (requestId=${result.requestId ?? receipt.id}); check wechat_history before retrying`,
        evidence,
      }, now);
      return {
        text: `[wechat] status_unknown (requestId=${result.requestId ?? receipt.id}): ${result.text}\n请先调用 wechat_history 核对聊天记录，切勿重复发送。`,
        submission: submittedCleanly ? 'submitted' : 'unknown',
      };
    }

    if (result.isError) {
      if (dispatch.followUpId) this.socialStore?.settleFollowUp(dispatch.followUpId, 'pending', Date.now() + 30 * 60_000);
      receipts.complete(receipt.id, {
        phase: 'failed',
        dispatchState: 'not-dispatched',
        outcome: 'failed',
        note: result.text.slice(0, 300),
        evidence,
      }, now);
      this.handleSendOutcome(false, chatId, result.text, now);
      this.experienceLog?.record({
        category: 'wechat_ops',
        provider: 'wechat',
        domain: 'social-context',
        tags: ['send-failure', mediaKind],
        taskSlug: receipt.id,
        summary: `微信发送 ${mediaKind} 失败（${senderRole}）`,
        lesson: `发送失败需先核对副本在线与权限状态，切勿盲目连续重试：${result.text.slice(0, 160)}`,
        outcome: 'failed',
        metadata: { bundleId: status.replicaBundleId, mediaKind, senderRole },
      });
      return { text: `[wechat] send failed: ${result.text}`, failed: true };
    }

    if (dispatch.followUpId) this.socialStore?.markFollowUpSent(dispatch.followUpId);
    this.handleSendOutcome(true, chatId, '', now);
    receipts.complete(receipt.id, {
      phase: 'verified',
      dispatchState: 'delivered',
      outcome: 'remote-acknowledged',
      note: `sent ${mediaKind} to ${chatId} via ${status.replicaBundleId}`,
      evidence,
    }, now);


    this.experienceLog?.record({
      category: 'wechat_ops',
      provider: 'wechat',
      domain: 'social-context',
      taskSlug: receipt.id,
      summary: `通过独立微信副本向 ${chatId} 发送 ${mediaKind} 成功`,
      lesson: `独立副本 ${status.replicaBundleId} 发送 ${mediaKind} 至白名单会话 ${chatId} 成功并已落盘幂等回执。`,
      outcome: 'verified',
      metadata: { chatId, bundleId: status.replicaBundleId, mediaKind, senderRole },
    });

    return { text: result.text };
  }

  private handleSendOutcome(ok: boolean, chatId: string, errorDetail: string, now: number): void {
    const transition = this.policy.recordSendOutcome(ok, now);
    if (transition.tripped && this.host) {
      const cfg = this.policy.snapshot();
      const alertText = cfg.rateLimitsEnabled
        ? `[微信通道告警] 连续 ${transition.consecutiveFailures} 次消息发送失败（最近会话 ${chatId}），已自动触发熔断降级至保守模式（${cfg.circuitBreakerConservativePerMin} 条/分钟）。最近错误：${errorDetail.slice(0, 180)}`
        : `[微信通道告警] 连续 ${transition.consecutiveFailures} 次消息发送失败（最近会话 ${chatId}；限频开关当前已关闭，仅告警不阻塞发送）。最近错误：${errorDetail.slice(0, 180)}`;
      this.host.log.warn('WeChat outbound circuit breaker tripped', {
        chatId,
        consecutiveFailures: transition.consecutiveFailures,
        conservativePerMin: cfg.circuitBreakerConservativePerMin,
      });
      this.experienceLog?.record({
        category: 'wechat_ops',
        provider: 'wechat',
        domain: 'social-context',
        tags: ['circuit-breaker', 'rate-limit'],
        summary: `微信通道连续 ${transition.consecutiveFailures} 次失败触发熔断降级`,
        lesson: `连续失败后已自动降级为保守限频（${cfg.circuitBreakerConservativePerMin} 条/分钟），应放缓外发节奏并排查副本健康状态。`,
        outcome: 'failed',
        metadata: { consecutiveFailures: transition.consecutiveFailures, conservativePerMin: cfg.circuitBreakerConservativePerMin },
      });
      void this.host.pushEvent({
        type: 'wechat.alert',
        source: this.id,
        origin: 'external',
        ts: new Date(now).toISOString(),
        text: alertText,
        senderKey: 'system:wechat-alert',
        meta: {
          kind: 'circuit-breaker-tripped',
          chatId,
          consecutiveFailures: transition.consecutiveFailures,
          conservativePerMin: cfg.circuitBreakerConservativePerMin,
        },
      }, { deliver: false }).catch(() => undefined);
    }
  }
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const num = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(min, Math.min(max, num));
}

/**
 * Returns a structured empty-match payload when `wechat_search` or `wechat_contacts`
 * yields no rows, preventing model retry loops on zero-match queries.
 */
export function normalizeWeChatEmptyResult(
  rawText: string,
  kind: 'messages' | 'contacts',
  query: string,
  chatId?: string,
): string {
  const trimmed = rawText.trim();
  const emptyPayload = () => JSON.stringify({
    found: false,
    kind,
    query,
    ...(chatId ? { chat_id: chatId } : {}),
    count: 0,
    results: [],
    hint: 'No matching WeChat records found. Do not repeat the same query; inform the user directly or ask for a clearer keyword.',
  }, null, 2);

  if (!trimmed || trimmed === '[]' || trimmed === '{}' || trimmed === 'null') {
    return emptyPayload();
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed) && parsed.length === 0) return emptyPayload();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const listKeys = ['results', 'messages', 'contacts', 'items', 'rows', 'data'];
      for (const key of listKeys) {
        if (Array.isArray(obj[key])) {
          return (obj[key] as unknown[]).length === 0 ? emptyPayload() : rawText;
        }
      }
      if (obj.count === 0 || obj.total === 0) return emptyPayload();
      if (Object.keys(obj).length === 0) return emptyPayload();
    }
  } catch {
    /* non-JSON text falls through verbatim */
  }
  return rawText;
}

const MAX_WECHAT_RECEIPT_CHARS = 7_500;

function summarizeWeChatDoctorRaw(raw: Record<string, unknown> | string | null | undefined, maxChars = 800): Record<string, unknown> | string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}...[truncated ${trimmed.length - maxChars} chars]`;
  }
  const serialized = JSON.stringify(raw);
  if (serialized.length <= maxChars) return raw;
  return `${serialized.slice(0, maxChars)}...[truncated ${serialized.length - maxChars} chars]`;
}

function serializeBoundedWeChatJson(payload: unknown, maxChars = MAX_WECHAT_RECEIPT_CHARS): string {
  const pretty = JSON.stringify(payload, null, 2);
  if (pretty.length <= maxChars) return pretty;
  const compact = JSON.stringify(payload);
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(200, maxChars - 32))}\n...[truncated]`;
}

function sniffBase64ImageMime(data: string, hintMime?: string): string {
  if (typeof hintMime === 'string' && hintMime.startsWith('image/')) return hintMime;
  if (data.startsWith('data:image/')) {
    const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(data);
    if (m?.[1]) return m[1];
  }
  if (data.startsWith('iVBORw0')) return 'image/png';
  if (data.startsWith('/9j/')) return 'image/jpeg';
  if (data.startsWith('R0lGOD')) return 'image/gif';
  if (data.startsWith('UklGR')) return 'image/webp';
  return '';
}

function compactWeChatHistoryRows(parsed: Record<string, unknown>, maxChars: number): Record<string, unknown> {
  const listKey = (['rows', 'messages', 'items'] as const).find((k) => Array.isArray(parsed[k]));
  if (!listKey) return parsed;
  const rawRows = parsed[listKey] as unknown[];
  const cleaned = rawRows.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const row = entry as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'string') {
        if (v.length > 300 && /^<\??(?:xml|msg)\b/i.test(v.trim())) {
          next[k] = `[XML payload, ${v.length} chars]`;
          continue;
        }
        if (v.length > 500) {
          next[k] = `${v.slice(0, 480)}...[+${v.length - 480} chars]`;
          continue;
        }
      }
      next[k] = v;
    }
    return next;
  });
  const baseCompact = JSON.stringify({ ...parsed, [listKey]: cleaned });
  if (baseCompact.length <= maxChars) return { ...parsed, [listKey]: cleaned };
  const kept: unknown[] = [];
  const budget = Math.max(800, maxChars - 220);
  let used = 0;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    const itemJson = JSON.stringify(cleaned[i]);
    if (kept.length > 0 && used + itemJson.length + 2 > budget) break;
    kept.unshift(cleaned[i]);
    used += itemJson.length + 2;
  }
  return {
    ...parsed,
    [listKey]: kept,
    truncated: true,
    totalRows: cleaned.length,
    keptRows: kept.length,
  };
}

/**
 * Extracts huge inline base64 image payloads from MCP JSON responses (both `content[]` and
 * arbitrary nested keys) into native Cortico `blobs` and local files, and bounds serialized
 * receipt size strictly under Cortico's 8,000-char warning threshold.
 */
export function formatWeChatMediaOutcome(
  rawText: string,
  tag: string,
  outputDir?: string,
  opts?: { maxTextChars?: number; compactHistory?: boolean },
): ToolOutcome {
  const maxTextChars = opts?.maxTextChars ?? MAX_WECHAT_RECEIPT_CHARS;
  const maybeHasBase64 = rawText.includes('"data"') || rawText.includes('base64') || rawText.includes('iVBORw0') || rawText.includes('/9j/') || rawText.includes('R0lGOD') || rawText.includes('UklGR');
  if (!maybeHasBase64 && rawText.length <= maxTextChars) {
    return { text: rawText };
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    const blobs: Array<{ bytes: Uint8Array; mime: string; name: string; fallbackText: string }> = [];
    const mediaDir = outputDir ?? join(tmpdir(), 'coopanion-wechat-media');
    const safeTag = tag.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'img';
    let imageSeq = 0;
    let oversizedError: string | null = null;

    const saveInlineImage = (rawData: string, mime: string): { type: 'image'; mimeType: string; bytes: number; savedPath: string } | null => {
      const stripped = rawData.startsWith('data:') ? rawData.slice(rawData.indexOf(',') + 1) : rawData;
      if (stripped.length > 14_000_000) {
        oversizedError = '[wechat] Image exceeds the 10 MB vision limit';
        return null;
      }
      mkdirSync(mediaDir, { recursive: true });
      const buf = Buffer.from(stripped, 'base64');
      const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'png';
      const name = `wechat_${safeTag}_${Date.now()}_${imageSeq++}.${ext}`;
      const savedPath = join(mediaDir, name);
      writeFileSync(savedPath, buf);
      if (blobs.length < 3) {
        blobs.push({
          bytes: new Uint8Array(buf),
          mime,
          name,
          fallbackText: `[WeChat image saved at ${savedPath}, ${buf.length} bytes]`,
        });
      }
      return { type: 'image', mimeType: mime, bytes: buf.length, savedPath };
    };

    const sanitizeNode = (node: unknown, depth = 0): unknown => {
      if (depth > 8 || node === null || node === undefined) return node;
      if (typeof node === 'string') {
        if (node.length >= 256) {
          const mime = sniffBase64ImageMime(node);
          if (mime) {
            const saved = saveInlineImage(node, mime);
            if (saved) return saved;
          }
        }
        if (node.length > 4_000) {
          return `${node.slice(0, 500)}...[omitted ${node.length - 500} chars]`;
        }
        return node;
      }
      if (Array.isArray(node)) {
        return node.map((item) => sanitizeNode(item, depth + 1));
      }
      if (typeof node === 'object') {
        const rec = node as Record<string, unknown>;
        const dataVal = typeof rec.data === 'string' ? rec.data : '';
        const hintMime = typeof rec.mimeType === 'string' ? rec.mimeType : (typeof rec.mime === 'string' ? rec.mime : undefined);
        const mime = dataVal.length > 0 ? sniffBase64ImageMime(dataVal, hintMime) : '';
        if (dataVal.length > 0 && mime) {
          const saved = saveInlineImage(dataVal, mime);
          if (saved) return saved;
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) {
          if (typeof v === 'string' && v.length >= 256 && /^(?:data|base64|image_base64|imageData|bytes)$/i.test(k)) {
            const fieldMime = sniffBase64ImageMime(v, hintMime);
            if (fieldMime) {
              const saved = saveInlineImage(v, fieldMime);
              if (saved) {
                out[k] = saved;
                continue;
              }
            }
          }
          out[k] = sanitizeNode(v, depth + 1);
        }
        return out;
      }
      return node;
    };

    let sanitized = sanitizeNode(parsed);
    if (oversizedError) return { text: oversizedError, failed: true };
    if (opts?.compactHistory && sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
      sanitized = compactWeChatHistoryRows(sanitized as Record<string, unknown>, maxTextChars);
    }
    const cleanText = serializeBoundedWeChatJson(sanitized, maxTextChars);
    return blobs.length > 0 ? { text: cleanText, blobs } : { text: cleanText };
  } catch {
    return { text: rawText.length > maxTextChars ? `${rawText.slice(0, Math.max(200, maxTextChars - 24))}\n...[truncated]` : rawText };
  }
}

/**
 * Inspects a raw `wechat_history` JSON payload for self-sent non-text media rows whose `server_id`
 * is `0` (meaning WeChat only wrote a local draft and CDN upload never finished, so the recipient
 * never received the image/file).
 */
function findUnuploadedSelfMediaLocalIds(rawText: string): string[] {
  try {
    const parsed = JSON.parse(rawText) as { rows?: Array<Record<string, unknown>> };
    const rows = Array.isArray(parsed?.rows) ? parsed.rows : [];
    const ids: string[] = [];
    for (const row of rows) {
      if (row?.sender_is_self !== true) continue;
      const localType = Number(row.local_type);
      const serverId = Number(row.server_id);
      if (Number.isFinite(localType) && localType !== 1 && serverId === 0) {
        ids.push(String(row.local_id ?? '?'));
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export interface WeChatAssembly {
  modelLanguage: () => ModelLanguage;
  language?: () => Language;
  readConfig: () => WeChatWorldConfig;
  gate: ActionGate;
  receipts: () => ActionReceiptLedger | null;
  confirmSend: (chatId: string, text: string, bundleId: string) => Promise<boolean>;
  experienceLogFile?: string;
  outboundRoots?: () => readonly string[];
  retainSocial?: (text: string, meta: { chatId: string; senderId: string; eventId: string; timestamp: string }) => string | null;
  socialSourceVisible?: (documentId: string) => boolean;
  socialDataDir?: string;
  getPresenceHint?: () => string | null;
  getDesktopSnapshot?: () => DesktopSnapshot;
  focusActive?: () => boolean;
  timezone?: () => string;
  onSocialActivity?: (signal: WeChatSocialActivitySignal) => void;
  onWorldCreated?: (world: WeChatWorld) => void;
  getVisionEndpoint?: () => WeChatVisionEndpoint | null;
  groupTaskExecutor?: WeChatGroupTaskExecutor;
  onEpisodicSignal?: (signal: RecordEpisodicSignalInput) => void;
  getReadyMemes?: (limit?: number) => Array<{ topic: string; summary: string }>;
  getAmbientMoodHint?: () => SocialAmbientMood | null;
  getPublicSelfCard?: () => WeChatPublicSelfCard | null;
  onOwnerMessage?: (msg: { chatId: string; senderId: string; text: string }) => string | null;
  onOwnerDmSent?: (text: string) => void;
  getSkillPlaybooksHint?: () => string | null;
  getInteractionToneNotes?: () => readonly string[];
  onOutboundReplySent?: (text: string) => void;
}

const SUMMARIES = {
  wechat_status: {
    zh: '检查独立 4.1.9 微信副本（wechat-use）安装状态、MCP 就绪情况、白名单/主人权限与免打扰状态。',
    en: 'Checks isolated 4.1.9 WeChat replica status, MCP readiness, whitelist/owner policy, and quiet hours.',
  },
  wechat_sessions: {
    zh: '列出独立微信副本中最近的私聊和群聊会话列表。',
    en: 'Lists recent private and group WeChat sessions from the isolated replica.',
  },
  wechat_contacts: {
    zh: '按关键词查询独立微信副本的联系人与群聊，获取精确 chat_id。',
    en: 'Searches contacts and groups in the isolated replica to resolve exact chat_id values.',
  },
  wechat_history: {
    zh: '读取独立微信副本中指定精确 chat_id 的近期聊天记录。',
    en: 'Reads recent message history for an exact chat_id from the isolated replica.',
  },
  wechat_search: {
    zh: '在独立微信副本中按关键词全文检索聊天消息。',
    en: 'Searches messages across the isolated WeChat replica.',
  },
  wechat_get_image: {
    zh: '解密并读取独立微信副本中的指定图片或带字表情包内容。',
    en: 'Decrypts and retrieves a specific image or sticker from the isolated WeChat replica.',
  },
  wechat_transcribe_audio: {
    zh: '调用 wechat-use 音频管线将收到的微信语音条（SILK_V3）转写为文字。',
    en: 'Transcribes an inbound WeChat SILK_V3 voice message into text.',
  },
  wechat_send: {
    zh: '通过独立微信副本向白名单会话发送文本、图片/表情包或文件附件（支持群 @mention 与防重队列）。',
    en: 'Sends text, an image/sticker, or a file attachment to a whitelisted WeChat chat behind ActionGate and idempotent receipts.',
  },
  wechat_send_voice: {
    zh: '用曦的本地 E12 声线合成语音并发送至白名单微信会话。',
    en: 'Synthesizes Xi voice audio via local E12 TTS and sends it to a whitelisted WeChat chat.',
  },
  wechat_mute: {
    zh: '查看、开启或解除指定微信会话/群聊的急停静默开关。',
    en: 'Inspects, enables, or releases emergency mute for a WeChat chat or group.',
  },
  wechat_proactive_check: {
    zh: '检查当前是否允许主动私聊主人或向白名单群发起自然破冰（校验免打扰与冷却）。',
    en: 'Checks whether proactive WeChat outreach to owner or a whitelisted group is permitted.',
  },
  wechat_sticker_search: {
    zh: '按情绪或玩梗意图在独立表情包资产库召回当前会话作用域内且 24 小时未重复的 Top-3 候选表情包。',
    en: 'Recalls Top-3 scope-isolated, 24h-cooled sticker candidates from the local Sticker Vault for a chat.',
  },
  wechat_whitelist: {
    zh: '（仅主人主会话）查看、新增或移除已核实入群的 `@chatroom` 微信群聊白名单并热更新生效。',
    en: '(Owner main session only) Lists, adds, or removes a verified `@chatroom` group in `allowedGroupChats` with live hot-reload.',
  },
  wechat_sticker_manage: {
    zh: '（仅主人主会话）查看表情包库存、热同步并清理脏记录、归档淘汰老图包目录、VLM 自动打标入库新图或删除指定表情包。',
    en: '(Owner main session only) Inspects Sticker Vault inventory, runs hot-sync/purge, archives legacy folders, imports new stickers with Vision tagging, or deletes entries.',
  },
} as const;

export function wechatDefinition(assembly: WeChatAssembly): WorldDefinition<WorldSection> {
  return {
    id: WECHAT_WORLD_ID,
    get label() {
      const language = assembly.language?.();
      return language === 'zh' || language === 'zh-Hant' ? '微信独立通道（wechat-use）' : 'WeChat (wechat-use)';
    },
    defaults: () => ({
      enabled: true,
      cliCommand: DEFAULT_WECHAT_CLI,
      readMcpCommand: DEFAULT_WECHAT_READ_MCP,
      sendMcpCommand: DEFAULT_WECHAT_SEND_MCP,
      bridgePort: DEFAULT_WECHAT_BRIDGE_PORT,
      inboundEnabled: true,
      replicaBundleId: ALLOWED_WECHAT_REPLICA_BUNDLE_ID,
      timeoutMs: DEFAULT_WECHAT_TIMEOUT_MS,
      ttsBaseUrl: 'http://127.0.0.1:9882',
      ttsVoice: 'n1t2',
      ttsModel: 'mlx-e12-8bit',
      autoTranscribeInboundVoice: true,
      ownerIds: DEFAULT_WECHAT_POLICY.ownerIds.join(','),
      styleRewriteMode: 'off',
      isolatedRawImageInputEnabled: false,
      allowedPrivateUsers: DEFAULT_WECHAT_POLICY.allowedPrivateUsers.join(','),
      allowedGroupChats: '',
      requireGroupMention: DEFAULT_WECHAT_POLICY.requireGroupMention,
      requireSendApproval: DEFAULT_WECHAT_POLICY.requireSendApproval,
      maxMessagesPerMinute: DEFAULT_WECHAT_POLICY.maxMessagesPerMinute,
      sendDelayMs: DEFAULT_WECHAT_POLICY.sendDelayMs,
      emergencyMuteMinutes: DEFAULT_WECHAT_POLICY.emergencyMuteMinutes,
      outboundVoiceEnabled: DEFAULT_WECHAT_POLICY.outboundVoiceEnabled,
      humanPacingEnabled: DEFAULT_WECHAT_PACING_CONFIG.humanPacingEnabled,
      inboundBatchWindowMs: DEFAULT_WECHAT_PACING_CONFIG.inboundBatchWindowMs,
      proactiveEnabled: DEFAULT_WECHAT_PROACTIVE_CONFIG.enabled,
      groupNaturalReplyCooldownSec: DEFAULT_WECHAT_PROACTIVE_CONFIG.groupNaturalReplyCooldownSec,
      groupNaturalReplyMaxPerHour: DEFAULT_WECHAT_PROACTIVE_CONFIG.groupNaturalReplyMaxPerHour,
      quietHoursStart: DEFAULT_WECHAT_PROACTIVE_CONFIG.quietHoursStart,
      quietHoursEnd: DEFAULT_WECHAT_PROACTIVE_CONFIG.quietHoursEnd,
      ownerCooldownMinutes: DEFAULT_WECHAT_PROACTIVE_CONFIG.ownerCooldownMinutes,
      groupCooldownMinutes: DEFAULT_WECHAT_PROACTIVE_CONFIG.groupCooldownMinutes,
      maxGroupIcebreakersPerDay: DEFAULT_WECHAT_PROACTIVE_CONFIG.maxGroupIcebreakersPerDay,
      groupTasksEnabled: DEFAULT_WECHAT_GROUP_TASK_CONFIG.enabled,
      groupImageDailyQuota: DEFAULT_WECHAT_GROUP_TASK_CONFIG.dailyImageQuotaPerUser,
    }),
    create: (ctx) => {
      const world = new WeChatWorld({
        modelLanguage: assembly.modelLanguage,
        readConfig: assembly.readConfig,
        gate: assembly.gate,
        receipts: assembly.receipts,
        outboundRoots: assembly.outboundRoots,
        retainSocial: assembly.retainSocial,
        socialSourceVisible: assembly.socialSourceVisible,
        confirmSend: assembly.confirmSend,
        persistAllowedGroups: (allowedGroupChats) => (ctx.persist as (patch: Record<string, unknown>) => void)({ allowedGroupChats }),
        ...(assembly.socialDataDir ? { socialDataDir: assembly.socialDataDir } : {}),
        ...(assembly.getPresenceHint ? { getPresenceHint: assembly.getPresenceHint } : {}),
        ...(assembly.getDesktopSnapshot ? { getDesktopSnapshot: assembly.getDesktopSnapshot } : {}),
        ...(assembly.focusActive ? { focusActive: assembly.focusActive } : {}),
        ...(assembly.timezone ? { timezone: assembly.timezone } : {}),
        ...(assembly.experienceLogFile ? { experienceLogFile: assembly.experienceLogFile } : {}),
        ...(assembly.onSocialActivity ? { onSocialActivity: assembly.onSocialActivity } : {}),
        ...(assembly.getVisionEndpoint ? { getVisionEndpoint: assembly.getVisionEndpoint } : {}),
        ...(assembly.groupTaskExecutor ? { groupTaskExecutor: assembly.groupTaskExecutor } : {}),
        ...(assembly.onEpisodicSignal ? { onEpisodicSignal: assembly.onEpisodicSignal } : {}),
        ...(assembly.getReadyMemes ? { getReadyMemes: assembly.getReadyMemes } : {}),
        ...(assembly.getAmbientMoodHint ? { getAmbientMoodHint: assembly.getAmbientMoodHint } : {}),
        ...(assembly.getPublicSelfCard ? { getPublicSelfCard: assembly.getPublicSelfCard } : {}),
        ...(assembly.onOwnerMessage ? { onOwnerMessage: assembly.onOwnerMessage } : {}),
        ...(assembly.onOwnerDmSent ? { onOwnerDmSent: assembly.onOwnerDmSent } : {}),
        ...(assembly.getSkillPlaybooksHint ? { getSkillPlaybooksHint: assembly.getSkillPlaybooksHint } : {}),
        ...(assembly.getInteractionToneNotes ? { getInteractionToneNotes: assembly.getInteractionToneNotes } : {}),
        ...(assembly.onOutboundReplySent ? { onOutboundReplySent: assembly.onOutboundReplySent } : {}),
      });
      assembly.onWorldCreated?.(world);
      return world;
    },
    describe: {
      tools: describeTools(WECHAT_TOOL_DECLS, SUMMARIES),
      events: [
        {
          type: 'wechat.message',
          description: {
            zh: '独立微信副本收到符合白名单与 @mention 门控的新消息（含拍一拍、引用、撤回、语音/图片与群破冰机会）。',
            en: 'New inbound WeChat message or proactive group icebreaker event passing policy gating from the isolated replica.',
          },
          trigger: 'debounce',
        },
        {
          type: 'wechat.social-message',
          description: {
            zh: '群聊或外部私聊的隔离社交入站记录（含自动语音转写，不进入主会话）。',
            en: 'Isolated social-context inbound message log (including voice transcripts, excluded from main session).',
          },
          trigger: 'debounce',
        },
        {
          type: 'wechat.social-reply',
          description: {
            zh: '独立社交会话向群聊或外部对象发出的回复记录。',
            en: 'Isolated social-context outbound reply log.',
          },
          trigger: 'debounce',
        },
        {
          type: 'wechat.alert',
          description: {
            zh: '微信通道异常熔断或风控告警（如连续发送失败自动降级至保守限频）。',
            en: 'WeChat channel safety or circuit-breaker alert.',
          },
          trigger: 'debounce',
        },
      ],
    },
  };
}

export { WeChatPolicyEngine, parseWeChatIdList, DEFAULT_WECHAT_POLICY, isEmergencyMuteCommand, isResumeCommand } from './policy.ts';
export type { WeChatPolicyConfig, NormalizedWeChatPolicyConfig, CircuitBreakerTransition, RateLimitSnapshot, WeChatInboundMessage, WeChatSenderRole } from './policy.ts';
export { WeChatUseStdioTransport, WeChatBridgeInboundListener, parseBridgeSsePayload, parseBridgeSsePayloads } from './transport.ts';
export type { WeChatTransport, WeChatTransportStatus, WeChatSendResult, WeChatSendOptions, WeChatInboundConfig, WeChatInboundStatus } from './transport.ts';
export { WeChatEventAnalyzer, detectMediaKindFromText, stripRawWeChatXmlForContext } from './events.ts';
export type { WeChatParsedEvent, WeChatStructuredEventKind, WeChatMediaMeta } from './events.ts';
export { computePacingDecision, computeDynamicBubbleGapMs, splitOutboundBubbles, enforceTurnBubbleBudget, classifyReplyUrgency, isConversationClosing, isAddressedToOtherParticipant, matchVocativeOtherMember, isPublicShareOrGroupQuestion, InboundMessageBatcher, DEFAULT_WECHAT_PACING_CONFIG } from './pacing.ts';
export { buildWeChatPublicSelfCard, extractPublicSelfSection, formatPublicModelLabel, formatWeChatPublicSelfCardPromptLines, sanitizePublicSelfLine, type WeChatPublicSelfCard, type BuildWeChatPublicSelfCardInput } from './public-self-card.ts';
export { buildDesktopPetStyleHint, buildWeChatOwnerStyleHint, buildWeChatSocialSystemPrompt, DEFAULT_WECHAT_BANNED_PHRASES, detectPseudoHumanExperience, isWeChatSilentStageDirection, mergeWeChatBannedPhrases, parseWeChatSocialStage1Output, sanitizePseudoHumanBackstory, sanitizeWeChatPlainText } from './style.ts';
export type { WeChatLengthMode, ParsedWeChatSocialDecision } from './style.ts';
export { WeChatStyleExemplarStore, type WeChatStyleExemplar, type WeChatStyleExemplarBundle } from './style-exemplars.ts';
export { WeChatStyleFeedbackStore, type StyleFeedbackBadCase, type StyleFeedbackSnapshot } from './style-feedback.ts';
export { decideWeChatStyleRewriteRoute, validateWeChatStyleRewrite, rewriteWeChatStyleWithLocalRouter, sanitizeBannedWeChatPhrases, WECHAT_STYLE_REWRITER_SYSTEM_PROMPT } from './style-rewriter.ts';
export type { WeChatStyleRouteDecision, WeChatStyleRewriteValidation, WeChatStyleRewriteResult, WeChatStyleRewriteParams, WeChatStyleRewriteAuditOptions } from './style-rewriter.ts';
export { appendStyleRewriteAudit, flushStyleRewriteAudit, STYLE_REWRITE_AUDIT_MAX_BYTES } from './style-rewrite-audit.ts';
export type { StyleRewriteAuditChannel, StyleRewriteAuditEntry } from './style-rewrite-audit.ts';
export type { WeChatPacingConfig, WeChatReplyUrgency, PacingDecision, OutboundBubble, AddressedToOtherOptions } from './pacing.ts';
export { WeChatProactiveEngine, DEFAULT_WECHAT_PROACTIVE_CONFIG } from './proactive.ts';
export type { WeChatProactiveConfig, ProactiveDecision, GroupContextSample, WeChatGroupHeat, WeChatWakeupTrigger, WeChatGroupEngagedState, EngagedFollowUpDecision } from './proactive.ts';
export { classifyWeChatContentDensity, classifyWeChatIntent, segmentWeChatContext, analyzeGroupThreads, checkPreSendFreshness, isPureWaterChatNoise, extractFutureCommitment, BACKGROUND_HEADER, DEFAULT_WECHAT_CONTEXT_WINDOW_CONFIG } from './context-window.ts';
export type { WeChatContentDensity, WeChatContextMessage, WeChatContextWindowConfig, SegmentedWeChatContext, ContextAssetExtraction, ExtractedSocialFact, ExtractedFutureCommitment, PreSendFreshnessVerdict, WeChatConversationThread, GroupThreadAnalysis } from './context-window.ts';
export { WeChatStickerVault, distillStickerUsageRule, selectPairedStickerForReply, splitUsageAndAvoid, isLowQualityStickerRecord, hasStickerSemanticConflict } from './sticker-vault.ts';
export type { StickerFormat, WeChatStickerRecord, StickerUpsertInput, StickerRecallCandidate, StickerRecallOptions, PairedStickerSelectParams } from './sticker-vault.ts';
export { extractLocalImageOcr, stripWatermarkOnlyOcr, cleanAndBoundLocalOcr, describeImageWithVisionEndpoint, resizeStickerForWeChat } from './vision.ts';
export type { WeChatVisionEndpoint, WeChatVisionCaptionResult } from './vision.ts';
export { WeChatSocialStore, classifyFamiliarityTier, formatSanitizedPresenceHint, extractMemberMemorySignals, isCleanOpenLoopText } from './social-graph.ts';
export type { FamiliarityTier, SocialGraphProfile, WeChatFollowUpRecord, MemberMemoryKind, MemberMemoryEntry, MemberMemorySummary } from './social-graph.ts';
export {
  DEFAULT_WECHAT_GROUP_TASK_CONFIG,
  formatLocalDateKey,
  parseWeChatGroupTaskAction,
  validateGroupImagePrompt,
  validatePublicGroupUrl,
} from './group-tasks.ts';
export type {
  ParsedGroupTaskAction,
  WeChatGroupImageGenRequest,
  WeChatGroupImageGenResult,
  WeChatGroupTaskConfig,
  WeChatGroupTaskExecutor,
  WeChatGroupTaskType,
  WeChatGroupWebLookupRequest,
  WeChatGroupWebLookupResult,
} from './group-tasks.ts';
export { WECHAT_TOOL_DECLS } from './tools.ts';
