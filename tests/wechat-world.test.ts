import { createRequire } from 'node:module';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { classifyWeChatContentDensity, classifyWeChatIntent } from '../core/worlds/wechat/context-window.ts';
import { describe, expect, it, vi } from 'vitest';
import { detectStyleComplaint } from '../core/growth/episodic-feedback.ts';
import { mkdtempSync, realpathSync, writeFileSync, rmSync, mkdirSync, symlinkSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createCipheriv } from 'node:crypto';
import { WeChatUseStdioTransport, WeChatBridgeInboundListener, wechatDoctorReadiness, parseWeChatSendResult, matchesWeChatAccountCache, isWeChatSubmissionAccepted, sanitizeWeChatMediaError, readWeChatStickerCache, fetchWeChatStickerFromCdn, isAllowedWeChatStickerCdnUrl } from '../core/worlds/wechat/transport.ts';
import { detectMediaKindFromText } from '../core/worlds/wechat/events.ts';
import { ActionGate } from '../core/action-gate.ts';
import { ActionReceiptLedger } from '../core/action-receipts.ts';
import { JsonlEventStore } from '../vendor/cortico/src/core/event-store.ts';
import type { WorldHost, ToolCallContext, CoreApi, ForkOptions } from 'cortico/core/types.ts';
import {
  WeChatPolicyEngine,
  WeChatWorld,
  readWeChatConfig,
  type WeChatTransport,
  WeChatEventAnalyzer,
  WeChatProactiveEngine,
  InboundMessageBatcher,
  computePacingDecision,
  computeDynamicBubbleGapMs,
  splitOutboundBubbles,
  enforceTurnBubbleBudget,
  sanitizeWeChatPlainText,
  isWeChatSilentStageDirection,
  parseWeChatSocialStage1Output,
  detectPseudoHumanExperience,
  sanitizePseudoHumanBackstory,
  buildDesktopPetStyleHint,
  buildWeChatOwnerStyleHint,
  buildWeChatSocialSystemPrompt,
  buildWeChatPublicSelfCard,
  matchVocativeOtherMember,
  WeChatStyleExemplarStore,
  WeChatStyleFeedbackStore,
  decideWeChatStyleRewriteRoute,
  validateWeChatStyleRewrite,
  rewriteWeChatStyleWithLocalRouter,
  sanitizeBannedWeChatPhrases,
  stripWatermarkOnlyOcr,
  cleanAndBoundLocalOcr,
  describeImageWithVisionEndpoint,
  stripRawWeChatXmlForContext,
  parseBridgeSsePayloads,
  splitUsageAndAvoid,
  isLowQualityStickerRecord,
  hasStickerSemanticConflict,
  selectPairedStickerForReply,
  isEmergencyMuteCommand,
  isResumeCommand,
  segmentWeChatContext,
  analyzeGroupThreads,
  checkPreSendFreshness,
  BACKGROUND_HEADER,
  extractFutureCommitment,
  WeChatStickerVault,
  WeChatSocialStore,
  formatSanitizedPresenceHint,
  isConversationClosing,
  isAddressedToOtherParticipant,
  isPublicShareOrGroupQuestion,
  isCleanOpenLoopText,
  DEFAULT_WECHAT_PACING_CONFIG,
  DEFAULT_WECHAT_POLICY,
  DEFAULT_WECHAT_PROACTIVE_CONFIG,
  parseBridgeSsePayload,
  formatWeChatMediaOutcome,
  type WeChatInboundMessage,
  type WeChatPolicyConfig,
} from '../core/worlds/wechat/index.ts';
import { coopanionPersona } from '../core/persona.ts';
import { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import { classifyToolDomain, detectLatestInboundChannel, selectToolsForContext, type RoutableToolSchema } from '../core/tools/registry.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';

function makePolicy(overrides: Partial<WeChatPolicyConfig> = {}): WeChatPolicyEngine {
  const cfg: WeChatPolicyConfig = {
    allowedPrivateUsers: ['filehelper', 'wxid_owner', 'wxid_friend'],
    ownerIds: ['filehelper', 'wxid_owner'],
    allowedGroupChats: ['12345@chatroom'],
    requireGroupMention: true,
    maxMessagesPerMinute: 3,
    sendDelayMs: 1000,
    requireSendApproval: false,
    emergencyMuteMinutes: 30,
    outboundVoiceEnabled: false,
    ...overrides,
  };
  return new WeChatPolicyEngine(() => cfg);
}

describe('WeChat P1 + P1.5 Policy, Events, Pacing & Proactive Engine', () => {
  it('reads digest-bound stickers from Emoticon paths and rejects encrypted, substituted and escaped cache files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-sticker-cache-'));
    const root = join(dir, 'account');
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=', 'base64');
    const md5 = createHash('md5').update(bytes).digest('hex');
    const cache = join(root, 'cache', '2026-11', 'Emoticon', md5.slice(0, 2));
    const persist = join(root, 'business', 'emoticon', 'Persist', md5.slice(0, 2));
    mkdirSync(cache, { recursive: true }); mkdirSync(persist, { recursive: true });
    try {
      writeFileSync(join(cache, md5), Buffer.alloc(32, 0xa7));
      expect(readWeChatStickerCache(root, md5).isError).toBe(true);
      writeFileSync(join(persist, md5), bytes);
      const result = readWeChatStickerCache(root, md5);
      expect(result.isError).toBe(false);
      expect(Buffer.from(JSON.parse(result.text).content[0].data, 'base64')).toEqual(bytes);
      rmSync(join(persist, md5));
      writeFileSync(join(cache, md5), bytes);
      expect(readWeChatStickerCache(root, md5).isError).toBe(false);
      rmSync(join(cache, md5));
      writeFileSync(join(dir, 'outside.png'), bytes);
      symlinkSync(join(dir, 'outside.png'), join(persist, md5));
      expect(readWeChatStickerCache(root, md5).isError).toBe(true);
      expect(readWeChatStickerCache(root, '../escape').isError).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('enforces owner vs external local-write privilege boundary (W1-4 / W3-3)', () => {
    const policy = makePolicy();
    expect(policy.resolveSenderRole('wxid_owner', 'wxid_owner')).toBe('owner');
    expect(policy.resolveSenderRole('wxid_friend', 'wxid_friend')).toBe('external');

    expect(policy.canTriggerLocalWrite({ chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false })).toBe(true);
    expect(policy.canTriggerLocalWrite({ chatId: 'wxid_friend', senderId: 'wxid_friend', isGroup: false })).toBe(false);
    // Even owner inside a group chat cannot trigger local workspace writes via group chat
    expect(policy.canTriggerLocalWrite({ chatId: '12345@chatroom', senderId: 'wxid_owner', isGroup: true })).toBe(false);
  });

  it('supports emergency mute and resume in groups and blocks outbound while muted (W4-1)', () => {
    const policy = makePolicy();
    const now = 1_700_000_000_000;

    // Non-whitelisted group ignored
    expect(policy.shouldProcessInbound({
      chatId: '99999@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: true, fromSelf: false, text: '@曦 你好',
    }, now)).toBe(false);

    // Emergency mute command silences the group immediately
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_owner', isGroup: true, isMentionedMe: true, fromSelf: false, text: '@曦 先别回了，安静会儿',
    }, now)).toBe(false);
    expect(policy.isChatMuted('12345@chatroom', now + 1000)).toBe(true);
    expect(policy.checkOutbound('12345@chatroom', now + 1000).allowed).toBe(false);

    // Subsequent mentions are dropped while muted
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: true, fromSelf: false, text: '@曦 在吗',
    }, now + 5000)).toBe(false);

    // Explicit resume command unmutes
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_owner', isGroup: true, isMentionedMe: true, fromSelf: false, text: '@曦 可以回了',
    }, now + 10_000)).toBe(true);
    expect(policy.isChatMuted('12345@chatroom', now + 11_000)).toBe(false);
  });

  it('detects pat bursts, quoted replies, recalls, and voice/image media (W2-2, W4-2, W6-1)', () => {
    const analyzer = new WeChatEventAnalyzer();
    const baseTime = 1_700_000_000_000;

    const p1 = analyzer.analyze({
      chatId: '12345@chatroom', senderId: 'wxid_a', senderName: '小明', isGroup: true, isMentionedMe: true, fromSelf: false,
      text: '"小明" 拍了拍 "曦"',
    }, baseTime);
    expect(p1.kind).toBe('pat');
    expect(p1.pat?.countInWindow).toBe(1);
    expect(p1.pat?.isBurst).toBe(false);

    analyzer.analyze({
      chatId: '12345@chatroom', senderId: 'wxid_a', senderName: '小明', isGroup: true, isMentionedMe: true, fromSelf: false,
      text: '"小明" 拍了拍 "曦"',
    }, baseTime + 5000);
    const p3 = analyzer.analyze({
      chatId: '12345@chatroom', senderId: 'wxid_a', senderName: '小明', isGroup: true, isMentionedMe: true, fromSelf: false,
      text: '"小明" 拍了拍 "曦"',
    }, baseTime + 10_000);
    expect(p3.pat?.countInWindow).toBe(3);
    expect(p3.pat?.isBurst).toBe(true);

    const quoted = analyzer.analyze({
      chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false, isMentionedMe: false, fromSelf: false,
      text: '这个具体几点？', quotedText: '明晚8点复盘', quotedSender: '烨',
    }, baseTime + 12_000);
    expect(quoted.kind).toBe('quote');
    expect(quoted.quote?.quotedText).toBe('明晚8点复盘');

    const recall = analyzer.analyze({
      chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false, isMentionedMe: false, fromSelf: false,
      text: '"烨" 撤回了一条消息',
    }, baseTime + 15_000);
    expect(recall.kind).toBe('recall');
    expect(analyzer.hasRecentRecall('wxid_owner', 30_000, baseTime + 20_000)).toBe(true);

    const voice = analyzer.analyze({
      chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false, isMentionedMe: false, fromSelf: false,
      text: '[语音] 5"', msgType: 34, serverId: '9876543210',
    }, baseTime + 25_000);
    expect(voice.kind).toBe('voice');
    expect(voice.media?.serverId).toBe('9876543210');
  });

  it('merges fragmented short messages and detects natural conversation closing (W3-2, W4-3, W6-3)', async () => {
    const flushed: Array<{ text: string; count: number }> = [];
    const batcher = new InboundMessageBatcher(() => 40, (merged, count) => {
      flushed.push({ text: merged.text, count });
    });

    const base: WeChatInboundMessage = {
      chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false, isMentionedMe: false, fromSelf: false, text: '帮我订杯咖啡',
    };
    batcher.enqueue(base);
    batcher.enqueue({ ...base, text: '算了不要咖啡了' });
    batcher.enqueue({ ...base, text: '改喝冰美式吧' });

    await new Promise((r) => setTimeout(r, 90));
    expect(flushed.length).toBe(1);
    expect(flushed[0]?.count).toBe(3);
    expect(flushed[0]?.text).toContain('改喝冰美式吧');

    expect(isConversationClosing('晚安')).toBe(true);
    expect(isConversationClosing('好嘞辛苦了')).toBe(true);
    expect(isConversationClosing('哈哈行先去忙了')).toBe(true);
    expect(isConversationClosing('帮我把明晚8点复盘写进日程')).toBe(false);

    const analyzer = new WeChatEventAnalyzer();
    const urgentMsg: WeChatInboundMessage = { ...base, text: '帮我把明晚8点复盘写进日程' };
    const urgentDecision = computePacingDecision(urgentMsg, analyzer.analyze(urgentMsg), 'owner', DEFAULT_WECHAT_PACING_CONFIG, () => 0.5);
    expect(urgentDecision.urgency).toBe('urgent');
    expect(urgentDecision.delayMs).toBeLessThanOrEqual(2500);

    const casualMsg: WeChatInboundMessage = { ...base, text: '哈哈今天天气不错' };
    const casualDecision = computePacingDecision(casualMsg, analyzer.analyze(casualMsg), 'external', DEFAULT_WECHAT_PACING_CONFIG, () => 0.8);
    expect(casualDecision.urgency).toBe('casual');
    expect(casualDecision.delayMs).toBeGreaterThanOrEqual(8000);
  });

  it('enforces quietHours and group icebreaker topic/seriousness/cooldown guards (W5-1, W5-2)', () => {
    const proactive = new WeChatProactiveEngine(() => ({
      ...DEFAULT_WECHAT_PROACTIVE_CONFIG,
      quietHoursStart: '23:00',
      quietHoursEnd: '08:00',
    }));

    const quietNight = new Date(2026, 10, 23, 23, 30, 0);
    const daytime = new Date(2026, 10, 23, 14, 0, 0);

    expect(proactive.canProactivelyMessageOwner(quietNight).allowed).toBe(false);
    expect(proactive.canProactivelyMessageOwner(daytime).allowed).toBe(true);
    proactive.recordOwnerProactive(daytime);
    expect(proactive.canProactivelyMessageOwner(new Date(daytime.getTime() + 5 * 60_000)).allowed).toBe(false);

    // Serious topic is suppressed
    const seriousSamples = [
      { senderId: 'u1', text: '最近公司裁员有点崩溃', timestamp: daytime.getTime() - 60_000 },
      { senderId: 'u2', text: '别闹，先说正经事吧', timestamp: daytime.getTime() - 30_000 },
      { senderId: 'u1', text: '好吧我们聊聊咖啡', timestamp: daytime.getTime() - 10_000 },
    ];
    expect(proactive.evaluateGroupIcebreaker('12345@chatroom', seriousSamples, daytime).allowed).toBe(false);

    // Lively interest topic is allowed, then enters cooldown
    const livelySamples = [
      { senderId: 'u1', text: '周末去喝手冲咖啡吗', timestamp: daytime.getTime() - 60_000 },
      { senderId: 'u2', text: '好呀，顺便聊下最近新番动漫', timestamp: daytime.getTime() - 30_000 },
      { senderId: 'u3', text: '加我一个！', timestamp: daytime.getTime() - 10_000 },
    ];
    const ok = proactive.evaluateGroupIcebreaker('12345@chatroom', livelySamples, daytime);
    expect(ok.allowed).toBe(true);
    expect(ok.matchedTopics).toContain('咖啡');
    proactive.recordGroupIcebreaker('12345@chatroom', daytime);
    expect(proactive.evaluateGroupIcebreaker('12345@chatroom', livelySamples, new Date(daytime.getTime() + 5 * 60_000)).allowed).toBe(false);
  });

  it('classifies SSE group heat (Hot/Warm/Cold) and manages @mention Engaged presence without consuming proactive quota', () => {
    const proactive = new WeChatProactiveEngine(() => ({
      ...DEFAULT_WECHAT_PROACTIVE_CONFIG,
      hotEvalMsgInterval: 8,
      engagedDurationMinutes: 6,
      engagedMaxFollowUpTurns: 2,
      engagedSilentExitMinutes: 5,
    }));
    const daytime = new Date(2026, 10, 23, 15, 0, 0);
    const baseMs = daytime.getTime();

    // Cold: 25 minutes old
    expect(proactive.classifyGroupHeat([
      { senderId: 'u1', text: '早上好', timestamp: baseMs - 25 * 60_000 },
    ], daytime)).toBe('cold');
    expect(proactive.evaluateSseGroupActivity('12345@chatroom', [
      { senderId: 'u1', text: '早上好', timestamp: baseMs - 25 * 60_000 },
    ], daytime).heat).toBe('cold');

    // Warm: 2 messages in last 10 minutes
    const warmSamples = [
      { senderId: 'u1', text: '下午喝手冲咖啡吗', timestamp: baseMs - 4 * 60_000 },
      { senderId: 'u2', text: '可以啊', timestamp: baseMs - 2 * 60_000 },
    ];
    expect(proactive.classifyGroupHeat(warmSamples, daytime)).toBe('warm');

    // Hot: >= 6 messages in last 3 minutes from >= 2 speakers
    const hotSamples = Array.from({ length: 6 }, (_, i) => ({
      senderId: i % 2 === 0 ? 'u1' : 'u2',
      text: i === 2 ? '最近那个动漫新番太好看了' : `群聊消息 ${i}`,
      timestamp: baseMs - (6 - i) * 20_000,
    }));
    expect(proactive.classifyGroupHeat(hotSamples, daytime)).toBe('hot');

    // First hot eval triggers immediately because lastEvalAt === 0, returning 15-90s chimeInDelayMs
    const hotEval = proactive.evaluateSseGroupActivity('12345@chatroom', hotSamples, daytime, () => 0.5);
    expect(hotEval.allowed).toBe(true);
    expect(hotEval.heat).toBe('hot');
    expect(hotEval.chimeInDelayMs).toBeGreaterThanOrEqual(15_000);
    expect(hotEval.chimeInDelayMs).toBeLessThanOrEqual(90_000);

    // Exhaust daily quota, then verify @mention wakeup resets cooldown & quota and opens Engaged mode
    proactive.recordGroupIcebreaker('12345@chatroom', daytime);
    proactive.recordGroupIcebreaker('12345@chatroom', daytime);
    proactive.recordGroupIcebreaker('12345@chatroom', daytime);
    expect(proactive.evaluateGroupIcebreaker('12345@chatroom', hotSamples, new Date(baseMs + 60_000)).allowed).toBe(false);

    const engaged = proactive.recordGroupWakeup('12345@chatroom', 'mention', new Date(baseMs + 90_000));
    expect(engaged.active).toBe(true);
    expect(proactive.evaluateGroupIcebreaker('12345@chatroom', hotSamples, new Date(baseMs + 91_000)).allowed).toBe(true);

    // Unmentioned follow-ups allowed up to 2 turns inside Engaged window
    const f1 = proactive.checkGroupEngagedFollowUp('12345@chatroom', '那你也觉得不错咯？', new Date(baseMs + 120_000));
    expect(f1.allowFollowUp).toBe(true);
    proactive.consumeEngagedFollowUp('12345@chatroom', new Date(baseMs + 120_000));

    // Closing signal immediately exits Engaged
    const fClose = proactive.checkGroupEngagedFollowUp('12345@chatroom', '好嘞先忙了', new Date(baseMs + 150_000));
    expect(fClose.allowFollowUp).toBe(false);
    expect(fClose.exited).toBe(true);
    expect(proactive.getGroupEngagedState('12345@chatroom', new Date(baseMs + 151_000))).toBeNull();
  });

  it('segments stale topics via 15m hard gap (3-way routing) and verifies pre-send freshness', () => {
    const now = 1_700_000_000_000;
    const messages = [
      // Stale (> 15m gap before current topic, within 2h)
      { senderId: 'u1', senderName: '阿明', text: '哈哈哈', timestamp: now - 45 * 60_000 },
      { senderId: 'u2', senderName: '小雨', text: '我明早答辩好紧张啊', timestamp: now - 44 * 60_000 },
      { senderId: 'u1', senderName: '阿明', text: '[动画表情]', timestamp: now - 43 * 60_000, mediaKind: 'emoji' },
      { senderId: 'u2', senderName: '小雨', text: '我在上海做前端开发', timestamp: now - 42 * 60_000 },
      // Active topic (within 15m)
      { senderId: 'u1', senderName: '阿明', text: '晚饭吃拉面还是火锅？', timestamp: now - 3 * 60_000 },
      { senderId: 'u2', senderName: '小雨', text: '火锅吧！', timestamp: now - 1 * 60_000 },
    ];

    const seg = segmentWeChatContext(messages, now, { hardGapMinutes: 15, maxActiveMessages: 18 });
    expect(seg.activeMessages).toHaveLength(2);
    expect(seg.staleMessages).toHaveLength(4);
    expect(seg.droppedNoiseCount).toBe(2); // '哈哈哈' and '[动画表情]'
    expect(seg.backgroundSummary).toContain(BACKGROUND_HEADER);
    expect(seg.extractedAssets.futureCommitments).toHaveLength(1);
    expect(seg.extractedAssets.futureCommitments[0]?.topic).toContain('答辩');
    expect(seg.extractedAssets.facts.length).toBeGreaterThanOrEqual(1);
    expect(seg.extractedAssets.stickerCandidates).toHaveLength(1);

    // Pre-send freshness check: cancel proactive chime-in if >= 3 newer messages arrived
    const snapshotTs = now - 60_000;
    const shiftedBuffer = [
      ...messages,
      { senderId: 'u3', text: '新话题1', timestamp: now - 40_000 },
      { senderId: 'u4', text: '新话题2', timestamp: now - 20_000 },
      { senderId: 'u1', text: '新话题3', timestamp: now - 10_000 },
    ];
    expect(checkPreSendFreshness(snapshotTs, shiftedBuffer, { isProactive: true, now }).action).toBe('cancel');
    expect(checkPreSendFreshness(snapshotTs, shiftedBuffer, { isProactive: false, isDirectMentionOrQuestion: true, now }))
      .toMatchObject({ action: 'quote_or_transition', transitionPrefix: '刚爬楼看到前面问的，' });
  });

  it('parses extended SSE bridge fields and maps all new WeChat tools to wechat domain', () => {
    const parsed = parseBridgeSsePayload(
      '{"chat_id":"wxid_owner","sender_wxid":"wxid_owner","server_id":7174711058743656808,"local_type":34,"text":"[语音] 5\\"","quoted_text":"刚才说的那个方案"}',
    );
    expect(parsed?.serverId).toBe('7174711058743656808');
    expect(parsed?.msgId).toBe('7174711058743656808');
    expect(parsed?.msgType).toBe(34);
    expect(parsed?.quotedText).toBe('刚才说的那个方案');

    for (const tool of ['wechat_transcribe_audio', 'wechat_get_image', 'wechat_mute', 'wechat_proactive_check', 'wechat_sticker_search']) {
      expect(classifyToolDomain(tool)).toBe('wechat');
    }
    expect(classifyToolDomain('wechat_send_voice')).toBe('wechat');
  });

  it('persists Sticker Vault with scope isolation, usage_rule distillation, 24h anti-fatigue cooldown, and exposes wechat_sticker_search', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-sticker-test-'));
    try {
      const vault = new WeChatStickerVault(join(dir, 'sticker-vault.sqlite'));
      const now = 1_700_000_000_000;
      const g1 = vault.upsertSticker({
        filePath: join(dir, 'flag.png'),
        format: 'png',
        xmlMd5: 'md5_group1_flag',
        ocrText: '我不信',
        visualVibe: '猫猫斜眼拆台',
        emotionTags: ['拆台', '无语'],
        precedingMessages: ['我今晚一定早睡', '十点准时躺平', '绝对不熬夜'],
        scope: '12345@chatroom',
        sourceSenderId: 'wxid_friend',
      });
      expect(g1.usage_rule).toContain('拆台');
      expect(g1.usage_rule).toContain('绝对不熬夜');

      vault.upsertSticker({
        filePath: join(dir, 'watermelon.gif'),
        format: 'gif',
        ocrText: '吃瓜',
        emotionTags: ['吃瓜', '看戏'],
        scope: 'global',
      });

      // Group 1 sees its own meme + global; Group 2 MUST NOT see Group 1's local meme (scope isolation)
      const g1Recalls = vault.recallForIntent('拆台', '12345@chatroom', { now });
      expect(g1Recalls.map((r) => r.id)).toContain(g1.id);
      const g2Recalls = vault.recallForIntent('拆台', '99999@chatroom', { now });
      expect(g2Recalls.map((r) => r.id)).not.toContain(g1.id);

      // Marking used activates 24h cooldown in that chat only
      vault.markUsed(g1.id, '12345@chatroom', now);
      expect(vault.recallForIntent('拆台', '12345@chatroom', { now: now + 2 * 3_600_000 })).toHaveLength(0);
      expect(vault.recallForIntent('拆台', '12345@chatroom', { now: now + 25 * 3_600_000 })).toHaveLength(1);
      expect(vault.summarizeGroupMemes('12345@chatroom')[0]).toContain('我不信');
      vault.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks Social Graph familiarity, cross-day follow-ups, and desensitized Presence Sync', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-social-test-'));
    try {
      const store = new WeChatSocialStore(join(dir, 'social-graph.sqlite'));
      const now = 1_700_000_000_000;

      // Familiarity progression: stranger -> acquaintance -> close
      let profile = store.recordInteraction('12345@chatroom', 'wxid_new', '小新', { now });
      expect(profile.tier).toBe('stranger');
      expect(store.buildToneHint('12345@chatroom', 'wxid_new')).toContain('礼貌客气');

      for (let i = 0; i < 12; i++) {
        profile = store.recordInteraction('12345@chatroom', 'wxid_new', '小新', {
          isDirectOrMention: true,
          sharedMeme: i === 5 ? '早睡立Flag' : undefined,
          now: now + i * 60_000,
        });
      }
      expect(profile.tier).toBe('close');
      expect(store.buildToneHint('12345@chatroom', 'wxid_new')).toContain('早睡立Flag');

      // Cross-day follow-up scheduling & due check
      const fup = store.scheduleCommitment('12345@chatroom', {
        senderId: 'wxid_new',
        senderName: '小新',
        topic: '明早答辩',
        timeCue: '明早',
        dueAtMs: now + 12 * 3_600_000,
        sourceText: '我明早答辩好紧张',
      }, now);
      expect(store.listDueFollowUps(now + 6 * 3_600_000)).toHaveLength(0);
      expect(store.listDueFollowUps(now + 13 * 3_600_000).map((f) => f.id)).toContain(fup.id);
      store.markFollowUpSent(fup.id);
      expect(store.listDueFollowUps(now + 14 * 3_600_000)).toHaveLength(0);
      store.close();

      // Desensitized Presence Sync never exposes private app names
      const nightHint = formatSanitizedPresenceHint(
        { capturedAt: now, appName: null, category: 'private', sameAppMinutes: 30, dwellSeconds: 1800, frontAppFullscreen: false, continuousCodingMinutes: 0, nowPlaying: null },
        { active: true, label: '写方案', durationMinutes: 25, startedAt: now, endsAt: now + 25 * 60_000, remainingMinutes: 15 },
        new Date(2026, 10, 24, 23, 30, 0),
      );
      expect(nightHint).toContain('困意');
      expect(nightHint).toContain('专注');
      expect(nightHint).not.toContain('1Password');
      expect(nightHint).not.toContain('写方案');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('WeChat authorization and dispatch integration', () => {
  it('does not promote private whitelist entries to owners and respects an empty owner list', () => {
    expect(readWeChatConfig({ allowedPrivateUsers: ['wxid_friend'] }).policy.ownerIds).not.toContain('wxid_friend');
    expect(readWeChatConfig({ ownerIds: [] }).policy.ownerIds).toEqual([]);
    const policy = makePolicy();
    expect(policy.canTriggerLocalWrite({ chatId: 'wxid_owner', senderId: 'wxid_friend', isGroup: false })).toBe(false);
    expect(policy.shouldProcessInbound({ chatId: 'wxid_unknown', senderId: 'wxid_owner', text: 'write', isGroup: false,
      isMentionedMe: false, fromSelf: false })).toBe(false);
  });

  it('recognizes cancel-mute as a resume instead of extending the mute', () => {
    const policy = makePolicy();
    policy.muteChat('wxid_owner');
    expect(policy.shouldProcessInbound({ chatId: 'wxid_owner', senderId: 'wxid_owner', text: '取消静音',
      isGroup: false, isMentionedMe: false, fromSelf: false })).toBe(true);
    expect(policy.isChatMuted('wxid_owner')).toBe(false);
  });

  it('enforces the rolling rate limit at dispatch for concurrent queued sends', async () => {
    vi.useFakeTimers();
    try {
      const policy = makePolicy({ bubbleGapMinMs: 1000, bubbleGapMaxMs: 1000 });
      const times: number[] = [];
      const pending = Array.from({ length: 4 }, () => policy.enqueueOutbound(async () => { times.push(Date.now()); }, 0, { chatId: 'wxid_owner' }));
      await vi.runAllTimersAsync();
      await Promise.all(pending);
      expect(times).toHaveLength(4);
      expect(times[3]! - times[0]!).toBeGreaterThanOrEqual(60_000);
    } finally { vi.useRealTimers(); }
  });

  it('enforces 3-layer token-bucket limits (private vs group short window, 5m/1h global long window, circuit breaker, dynamic elapsed-time pacing)', async () => {
    vi.useFakeTimers();
    try {
      const policy = makePolicy({
        maxMessagesPerMinute: 10,
        privateShortWindowPerMin: 10,
        groupShortWindowPerMin: 6,
        longWindow5MinMax: 8,
        longWindow1HourMax: 12,
        bubbleGapMinMs: 2000,
        bubbleGapMaxMs: 2000,
        circuitBreakerFailureThreshold: 2,
        circuitBreakerConservativePerMin: 2,
      });

      // Dynamic elapsed-time deduction: when a slow transport takes 4000ms (> 2000ms gap), next bubble waits 0ms
      const starts: number[] = [];
      const p1 = policy.enqueueOutbound(async () => {
        starts.push(Date.now());
        await new Promise((r) => setTimeout(r, 4000));
      }, 0, { chatId: 'wxid_owner' });
      const p2 = policy.enqueueOutbound(async () => {
        starts.push(Date.now());
      }, 0, { chatId: 'wxid_owner' });
      await vi.runAllTimersAsync();
      await Promise.all([p1, p2]);
      expect(starts[1]! - starts[0]!).toBe(4000);
      expect(computeDynamicBubbleGapMs(4000, 1500, 3500, () => 0.5)).toBe(0);
      expect(computeDynamicBubbleGapMs(500, 1500, 3500, () => 0.5)).toBe(2000);

      // Group short window (6/min) vs global 5-min window (8/5min)
      for (let i = 0; i < 6; i++) {
        const v = policy.checkOutbound('12345@chatroom', Date.now(), true);
        expect(v.allowed).toBe(true);
        const p = policy.enqueueOutbound(async () => {}, 0, { chatId: '12345@chatroom' });
        await vi.runAllTimersAsync();
        await p;
      }
      // Now 6 in group + 2 earlier in private = 8 global in 5 min; group is blocked by short-window and private by long-window-5m
      expect(policy.checkOutbound('12345@chatroom', Date.now(), true)).toMatchObject({ allowed: false, layer: 'short-window' });
      expect(policy.checkOutbound('wxid_owner', Date.now(), true)).toMatchObject({ allowed: false, layer: 'long-window-5m' });

      // Circuit breaker: 2 consecutive failures -> conservative 2/min mode; 1 success recovers
      expect(policy.recordSendOutcome(false).tripped).toBe(false);
      expect(policy.recordSendOutcome(false)).toMatchObject({ tripped: true, conservativeMode: true, consecutiveFailures: 2 });
      expect(policy.isCircuitBreakerActive()).toBe(true);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      // Dispatch 2 sends in conservative mode, 3rd hits circuit-breaker layer
      for (let i = 0; i < 2; i++) {
        const p = policy.enqueueOutbound(async () => {}, 0, { chatId: 'wxid_owner' });
        await vi.runAllTimersAsync();
        await p;
      }
      expect(policy.checkOutbound('wxid_owner', Date.now(), true)).toMatchObject({ allowed: false, layer: 'circuit-breaker' });
      expect(policy.recordSendOutcome(true)).toMatchObject({ recovered: true, conservativeMode: false });
      expect(policy.checkOutbound('wxid_owner', Date.now(), true).allowed).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('splits conversational replies into short bubbles and enforces Turn bubble/sticker budget', () => {
    const short = splitOutboundBubbles('好嘞，收到啦！');
    expect(short).toEqual(['好嘞，收到啦！']);

    const code = splitOutboundBubbles('```ts\nconst a = 1;\nconst b = 2;\n```\n这是一段较长的代码示例说明文字，不应该被切碎。');
    expect(code).toHaveLength(1);

    const multi = splitOutboundBubbles('哈哈我也刚看到这个消息，感觉今天大家都在讨论这件事！不过我觉得下午再去喝杯冰美式更舒服。晚上回去再一起看新番吧！', 3);
    expect(multi.length).toBeGreaterThanOrEqual(2);
    expect(multi.length).toBeLessThanOrEqual(3);

    const budgeted = enforceTurnBubbleBudget([
      { kind: 'text', text: '第一句' },
      { kind: 'text', text: '第二句' },
      { kind: 'text', text: '第三句' },
      { kind: 'text', text: '第四句' },
      { kind: 'sticker', imagePath: '/tmp/s1.png' },
      { kind: 'sticker', imagePath: '/tmp/s2.png' },
    ], 3, 1);
    expect(budgeted).toHaveLength(3);
    expect(budgeted.filter((b) => b.kind === 'sticker')).toHaveLength(1);
    expect(budgeted.filter((b) => b.kind === 'text')).toHaveLength(2);
  });

  it('drops a queued reply even when the chat is muted and resumed before its dispatch', async () => {
    vi.useFakeTimers();
    try {
      const policy = makePolicy();
      let sent = false;
      const pending = policy.enqueueOutbound(async () => { sent = true; }, 5000, { chatId: 'wxid_owner' });
      const rejected = expect(pending).rejects.toThrow('cancelled');
      await vi.advanceTimersByTimeAsync(100);
      policy.muteChat('wxid_owner'); policy.unmuteChat('wxid_owner');
      await vi.runAllTimersAsync(); await rejected;
      expect(sent).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  function harness(confirm?: () => Promise<boolean>, options: Partial<ConstructorParameters<typeof WeChatWorld>[0]> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-dispatch-test-'));
    const media = join(dir, 'media'); mkdirSync(media);
    const cfg = readWeChatConfig({ allowedPrivateUsers: ['wxid_owner', 'wxid_friend'], ownerIds: ['wxid_owner'],
      allowedGroupChats: ['12345@chatroom'], requireSendApproval: Boolean(confirm), humanPacingEnabled: false,
      inboundEnabled: false, inboundBatchWindowMs: 0 });
    const receipts = new ActionReceiptLedger(join(dir, 'receipts.json'));
    const gate = new ActionGate({ platformWrites: () => true, imageGeneration: () => true, imageSaving: () => true,
      mediaUpload: () => true, computerInput: () => true, desktopTargetAllowed: () => false,
      wechatSendAllowed: () => true });
    const sent: Array<{ chatId: string; text: string }> = [];
    const empty = async () => ({ text: '[]', isError: false });
    const transport: WeChatTransport = {
      getStatus: async () => ({ installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
        replicaBundleId: cfg.replicaBundleId, managedAccountId: 'replica-account', doctorSummary: 'ready' }),
      listSessions: empty, listContacts: empty, getHistory: empty, searchMessages: empty, getImage: empty,
      transcribeAudio: async () => ({ ok: true, transcript: 'hello', rawText: 'hello' }),
      synthesizeVoice: async () => ({ ok: false, error: 'not needed' }),
      sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return { text: 'sent', isError: false, ambiguous: false }; },
      close: async () => {},
    };
    const world = new WeChatWorld({ modelLanguage: () => 'zh', readConfig: () => cfg, gate, receipts: () => receipts,
      confirmSend: confirm ?? (async () => true), transport, outboundRoots: () => [media], socialDataDir: join(dir, 'wechat'), ...options });
    const run = (name: string, args: Record<string, unknown>, context: Partial<ToolCallContext> = {}) => world.tools().find(tool => tool.name === name)!.handler(args,
      { role: 'main', log: { info() {}, warn() {}, error() {}, debug() {}, emit() {} }, ...context } as never);
    return { dir, media, cfg, world, sent, run, receipts, transport };
  }

  it('disables outbound voice by default and returns structured fallback on empty search/contacts', async () => {
    const h = harness();
    try {
      expect(h.cfg.policy.outboundVoiceEnabled).toBe(false);
      expect(h.world.tools().some(tool => tool.name === 'wechat_send_voice')).toBe(false);
      const searchRes = await h.run('wechat_search', { query: '火星人999' });
      expect(typeof searchRes).toBe('object');
      const searchObj = searchRes as { text: string; failed?: boolean };
      expect(searchObj.failed).toBeUndefined();
      const parsedSearch = JSON.parse(searchObj.text) as Record<string, unknown>;
      expect(parsedSearch.found).toBe(false);
      expect(parsedSearch.count).toBe(0);
      expect(parsedSearch.query).toBe('火星人999');
      expect(String(parsedSearch.hint)).toContain('Do not repeat');

      const contactRes = await h.run('wechat_contacts', { query: '不存在的人' });
      const contactObj = contactRes as { text: string; failed?: boolean };
      expect(contactObj.failed).toBeUndefined();
      expect((JSON.parse(contactObj.text) as Record<string, unknown>).found).toBe(false);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('exposes wechat_sticker_search and enforces 24h cooldown after sending a vaulted sticker', async () => {
    const h = harness();
    try {
      const stickerFile = join(h.media, 'doge.png');
      writeFileSync(stickerFile, 'png-bytes');
      const vault = new WeChatStickerVault(join(h.dir, 'wechat', 'sticker-vault.sqlite'));
      vault.upsertSticker({
        filePath: stickerFile,
        format: 'png',
        ocrText: '尊嘟假嘟',
        emotionTags: ['吃瓜', '惊讶'],
        scope: '12345@chatroom',
      });
      vault.close();

      const beforeRes = await h.run('wechat_sticker_search', { chat_id: '12345@chatroom', intent: '吃瓜' }) as { text: string; failed?: boolean };
      expect(beforeRes.failed).toBeUndefined();
      const beforeJson = JSON.parse(beforeRes.text) as { count: number; candidates: Array<{ file_path: string }> };
      expect(beforeJson.count).toBe(1);
      expect(beforeJson.candidates[0]?.file_path).toBe(realpathSync(stickerFile));

      // Sending the vaulted sticker triggers 24h cooldown in 12345@chatroom
      const sendRes = await h.run('wechat_send', { chat_id: '12345@chatroom', image_path: stickerFile }) as { text: string; failed?: boolean };
      expect(sendRes.failed).toBeUndefined();

      const afterRes = await h.run('wechat_sticker_search', { chat_id: '12345@chatroom', intent: '吃瓜' }) as { text: string; failed?: boolean };
      expect((JSON.parse(afterRes.text) as { count: number }).count).toBe(0);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('blocks a second identical send after the first has succeeded', async () => {
    const h = harness();
    try {
      expect(await h.run('wechat_send', { chat_id: 'wxid_owner', text: 'hello' })).not.toHaveProperty('failed', true);
      expect(await h.run('wechat_send', { chat_id: 'wxid_owner', text: 'hello' })).toHaveProperty('failed', true);
      expect(h.sent).toHaveLength(1);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('rejects unauthorized files and symlink escapes before sending', async () => {
    const h = harness();
    try {
      const secret = join(h.dir, 'private.txt'); writeFileSync(secret, 'private');
      symlinkSync(secret, join(h.media, 'escape.txt'));
      for (const path of [secret, join(h.media, 'escape.txt')]) {
        expect(await h.run('wechat_send', { chat_id: 'wxid_owner', file_path: path })).toHaveProperty('failed', true);
      }
      expect(h.sent).toHaveLength(0);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('cancels a media send if the approved file changes during confirmation', async () => {
    let image = '';
    const h = harness(async () => { writeFileSync(image, 'changed'); return true; });
    try {
      image = join(h.media, 'image.png'); writeFileSync(image, 'original');
      expect(await h.run('wechat_send', { chat_id: 'wxid_owner', image_path: image })).toHaveProperty('failed', true);
      expect(h.sent).toHaveLength(0);
      expect(h.receipts.listUnresolved()).toHaveLength(0);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('keeps group conversation out of main and supplies cognition only that chat history', async () => {
    const h = harness();
    try {
      const store = new JsonlEventStore({ dataDir: join(h.dir, 'events'), run: 'test' });
      store.append({ type: 'desktop-pet.message', source: 'desktop-pet', origin: 'external', ts: new Date().toISOString(),
        text: 'owner private secret', senderKey: 'owner' });
      store.append({ type: 'wechat.social-message', source: 'wechat', origin: 'external', ts: new Date().toISOString(),
        text: 'another chat secret', senderKey: 'other@chatroom' });
      const delivered: string[] = [];
      let brief = '';
      const host = { store, pushEvent: async (event: Parameters<WorldHost['pushEvent']>[0], opts?: { deliver?: boolean }) => {
        if (opts?.deliver !== false) delivered.push(event.text);
        return store.append({ ...event, origin: event.origin ?? 'external', blobs: undefined });
      }, cognition: { request: async (req: { brief: string; tools?: string[] }) => {
        brief = req.brief; expect(req.tools).toEqual([]); return { text: 'hello group' };
      } }, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as WorldHost;
      await h.world.start(host);
      h.world.acceptInbound({ chatId: '12345@chatroom', senderId: 'wxid_friend', text: '@曦 hello',
        isGroup: true, isMentionedMe: true, fromSelf: false });
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      expect(delivered).toEqual([]);
      expect(brief).toContain('hello');
      expect(brief).not.toContain('secret');
      expect(h.sent[0]?.chatId).toBe('12345@chatroom');
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('auto-transcribes unmentioned group voice messages and exposes them to subsequent @mentions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-voice-observe-'));
    const media = join(dir, 'media'); mkdirSync(media);
    const cfg = readWeChatConfig({
      allowedPrivateUsers: ['wxid_owner'],
      ownerIds: ['wxid_owner'],
      allowedGroupChats: ['12345@chatroom'],
      requireSendApproval: false,
      humanPacingEnabled: false,
      inboundEnabled: false,
      inboundBatchWindowMs: 0,
      autoTranscribeInboundVoice: true,
    });
    const receipts = new ActionReceiptLedger(join(dir, 'receipts.json'));
    const gate = new ActionGate({
      platformWrites: () => true, imageGeneration: () => true, imageSaving: () => true,
      mediaUpload: () => true, computerInput: () => true, desktopTargetAllowed: () => false,
      wechatSendAllowed: () => true,
    });
    const sent: Array<{ chatId: string; text: string }> = [];
    const transcribedIds: string[] = [];
    const empty = async () => ({ text: '[]', isError: false });
    const transport: WeChatTransport = {
      getStatus: async () => ({
        installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
        replicaBundleId: cfg.replicaBundleId, managedAccountId: 'replica-account', doctorSummary: 'ready',
      }),
      listSessions: empty, listContacts: empty, getHistory: empty, searchMessages: empty, getImage: empty,
      transcribeAudio: async (serverId) => {
        transcribedIds.push(serverId);
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { ok: true, transcript: '晚上一起去吃火锅吧', rawText: '晚上一起去吃火锅吧' };
      },
      synthesizeVoice: async () => ({ ok: false, error: 'disabled' }),
      sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return { text: 'sent', isError: false, ambiguous: false }; },
      close: async () => {},
    };
    const world = new WeChatWorld({
      modelLanguage: () => 'zh', readConfig: () => cfg, gate, receipts: () => receipts,
      confirmSend: async () => true, transport, outboundRoots: () => [media], socialDataDir: join(dir, 'wechat'),
    });
    try {
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      let capturedBrief = '';
      const host = {
        store,
        pushEvent: async (event: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...event, origin: event.origin ?? 'external', blobs: undefined }),
        cognition: {
          request: async (req: { brief: string }) => {
            capturedBrief = req.brief;
            return { text: '听到啦，你说晚上去吃火锅～' };
          },
        },
        log: { info() {}, warn() {}, error() {}, debug() {} },
      } as unknown as WorldHost;
      await world.start(host);

      const baseTs = Date.now();
      // Unmentioned voice message starts transcribing asynchronously
      const observePromise = world.observeGroupMessage({
        chatId: '12345@chatroom',
        groupId: '12345@chatroom',
        senderId: 'wxid_friend',
        senderName: '小明',
        text: '[语音消息]',
        msgType: '34',
        serverId: '7174711058743656808',
        isGroup: true,
        isMentionedMe: false,
        fromSelf: false,
        timestamp: baseTs,
      });
      // Immediately followed by an @mention asking about the voice before whisper finishes
      world.acceptInbound({
        chatId: '12345@chatroom',
        groupId: '12345@chatroom',
        senderId: 'wxid_friend',
        senderName: '小明',
        text: '@曦 我刚发的语音说了啥',
        isGroup: true,
        isMentionedMe: true,
        fromSelf: false,
        timestamp: baseTs + 10,
      });
      await observePromise;
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(transcribedIds).toEqual(['7174711058743656808']);
      expect(capturedBrief).toContain('[自动语音转写]: 晚上一起去吃火锅吧');
    } finally { await world.stop(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('merges rapid Engaged follow-up bursts into one turn and treats direct group @mentions as urgent', async () => {
    const analyzer = new WeChatEventAnalyzer();
    const mentionMsg = {
      chatId: '12345@chatroom',
      senderId: 'wxid_friend',
      text: '@曦 在干嘛',
      isGroup: true,
      isMentionedMe: true,
      fromSelf: false,
    };
    const pacing = computePacingDecision(
      mentionMsg,
      analyzer.analyze(mentionMsg),
      'external',
      readWeChatConfig({ humanPacingEnabled: true }).pacing,
    );
    expect(pacing.urgency).toBe('urgent');
    expect(pacing.delayMs).toBeLessThanOrEqual(2_500);

    const dir = mkdtempSync(join(tmpdir(), 'wechat-engaged-burst-'));
    const media = join(dir, 'media'); mkdirSync(media);
    const cfg = readWeChatConfig({
      allowedPrivateUsers: ['wxid_owner'],
      ownerIds: ['wxid_owner'],
      allowedGroupChats: ['12345@chatroom'],
      requireSendApproval: false,
      humanPacingEnabled: false,
      inboundEnabled: false,
      inboundBatchWindowMs: 30,
    });
    const receipts = new ActionReceiptLedger(join(dir, 'receipts.json'));
    const gate = new ActionGate({
      platformWrites: () => true, imageGeneration: () => true, imageSaving: () => true,
      mediaUpload: () => true, computerInput: () => true, desktopTargetAllowed: () => false,
      wechatSendAllowed: () => true,
    });
    const sent: Array<{ chatId: string; text: string }> = [];
    const empty = async () => ({ text: '[]', isError: false });
    const transport: WeChatTransport = {
      getStatus: async () => ({
        installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
        replicaBundleId: cfg.replicaBundleId, managedAccountId: 'replica-account', doctorSummary: 'ready',
      }),
      listSessions: empty, listContacts: empty, getHistory: empty, searchMessages: empty, getImage: empty,
      transcribeAudio: async () => ({ ok: true, transcript: '测试语音内容', rawText: '测试语音内容' }),
      synthesizeVoice: async () => ({ ok: false, error: 'disabled' }),
      sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return { text: 'sent', isError: false, ambiguous: false }; },
      close: async () => {},
    };
    const world = new WeChatWorld({
      modelLanguage: () => 'zh', readConfig: () => cfg, gate, receipts: () => receipts,
      confirmSend: async () => true, transport, outboundRoots: () => [media], socialDataDir: join(dir, 'wechat'),
    });
    try {
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      const cognitionCalls: string[] = [];
      const host = {
        store,
        pushEvent: async (event: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...event, origin: event.origin ?? 'external', blobs: undefined }),
        cognition: {
          request: async (req: { brief: string }) => {
            cognitionCalls.push(req.brief);
            return { text: `回复#${cognitionCalls.length}` };
          },
        },
        log: { info() {}, warn() {}, error() {}, debug() {} },
      } as unknown as WorldHost;
      await world.start(host);

      const t0 = Date.now();
      // Direct @mention activates Engaged mode
      world.acceptInbound({
        chatId: '12345@chatroom', groupId: '12345@chatroom', senderId: 'wxid_friend',
        text: '@曦 在干嘛', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0,
      });
      await vi.waitFor(() => expect(sent).toHaveLength(1));

      // Rapid burst of 2 unmentioned messages merges into ONE Engaged follow-up turn
      await world.observeGroupMessage({
        chatId: '12345@chatroom', groupId: '12345@chatroom', senderId: 'wxid_friend',
        text: '想你了', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + 100,
      });
      await world.observeGroupMessage({
        chatId: '12345@chatroom', groupId: '12345@chatroom', senderId: 'wxid_friend',
        text: '找你聊聊天', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0 + 110,
      });
      await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 5_000 });
      expect(cognitionCalls).toHaveLength(2);
      expect(cognitionCalls[1]).toContain('想你了');
      expect(cognitionCalls[1]).toContain('找你聊聊天');
    } finally { await world.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
  function socialHost(h: ReturnType<typeof harness>, request: NonNullable<WorldHost['cognition']>['request']) {
    h.cfg.policy.bubbleGapMinMs = 0; h.cfg.policy.bubbleGapMaxMs = 0;
    const store = new JsonlEventStore({ dataDir: join(h.dir, 'events'), run: 'acceptance' });
    return { store, cognition: { request }, pushEvent: async (event: Parameters<WorldHost['pushEvent']>[0]) =>
      store.append({ ...event, origin: event.origin ?? 'external', blobs: undefined }),
      log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as WorldHost;
  }

  it('enforces sticker scope, copied-file identity and concurrent cooldown at the actual dispatch boundary', async () => {
    const h = harness();
    h.cfg.policy.bubbleGapMinMs = 0; h.cfg.policy.bubbleGapMaxMs = 0;
    h.cfg.policy.allowedGroupChats.push('other@chatroom');
    const vault = new WeChatStickerVault(join(h.dir, 'wechat', 'sticker-vault.sqlite'));
    try {
      const image = join(h.media, 'meme.png'); const copy = join(h.media, 'copy.png');
      writeFileSync(image, 'synthetic-sticker'); writeFileSync(copy, 'synthetic-sticker');
      vault.upsertSticker({ filePath: image, format: 'png', scope: '12345@chatroom', emotionTags: ['吃瓜'] });
      const blocked = await h.run('wechat_send', { chat_id: 'other@chatroom', image_path: copy }) as { failed?: boolean; text: string };
      expect(blocked.failed).toBe(true); expect(blocked.text).toContain('scope');
      const results = await Promise.all([image, copy].map(image_path => h.run('wechat_send', { chat_id: '12345@chatroom', image_path })));
      expect(results.filter(result => !(result as { failed?: boolean }).failed)).toHaveLength(1);
      expect(h.sent).toHaveLength(1);
      expect(vault.recallForIntent('吃瓜', '12345@chatroom')).toHaveLength(0);
    } finally { vault.close(); await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('caps all sends in one Core generation and permits a new generation', async () => {
    const h = harness();
    h.cfg.policy.maxMessagesPerMinute = 10; h.cfg.policy.bubbleGapMinMs = 0; h.cfg.policy.bubbleGapMaxMs = 0;
    try {
      const ctx = { sessionId: 'fixture-session', generationToken: 'generation-one' };
      const cap = h.cfg.policy.maxBubblesPerTurn ?? DEFAULT_WECHAT_POLICY.maxBubblesPerTurn;
      const outputs = [];
      for (let i = 0; i < cap + 2; i++) outputs.push(await h.run('wechat_send', { chat_id: 'wxid_owner', text: `one-${i}` }, ctx));
      expect(h.sent).toHaveLength(cap);
      expect(outputs.slice(cap).every(out => (out as { failed?: boolean }).failed)).toBe(true);
      await h.run('wechat_send', { chat_id: 'wxid_owner', text: 'new generation' }, { ...ctx, generationToken: 'generation-two' });
      expect(h.sent).toHaveLength(cap + 1);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('resets WeChat turn bubble budget on new owner inbound event, allows owner-DM-directed group send, and warns on server_id=0 history media', async () => {
    const h = harness();
    h.cfg.policy.maxBubblesPerTurn = 2;
    h.cfg.policy.bubbleGapMinMs = 0;
    h.cfg.policy.bubbleGapMaxMs = 0;
    const host = socialHost(h, async () => ({ text: '' }));
    h.transport.getHistory = async () => ({
      isError: false,
      text: JSON.stringify({
        rows: [
          { local_id: 33, server_id: 0, local_type: 3, sender_is_self: true, message_content: '[image]' },
        ],
      }),
    });
    await h.world.start(host);
    try {
      const store = host.store as JsonlEventStore;
      const ctx = { sessionId: 'main', generationToken: 'long-lived-session-gen' };

      // 1. Owner WeChat DM #1 arrives -> directed send to cold whitelisted group succeeds + 2 bubbles fill ev #1 budget
      store.append({
        type: 'wechat.message', source: 'wechat', origin: 'external',
        ts: new Date().toISOString(), text: '[微信私聊 wxid_owner] 哥: 去群里自我介绍',
        senderKey: 'wxid_owner', meta: { chatId: 'wxid_owner', canTriggerLocalWrite: true },
      });
      const grp = await h.run('wechat_send', { chat_id: '12345@chatroom', text: '大家好我是曦' }, ctx) as { failed?: boolean };
      expect(grp.failed).not.toBe(true);
      const dm1 = await h.run('wechat_send', { chat_id: 'wxid_owner', text: '群里发好啦' }, ctx) as { failed?: boolean };
      expect(dm1.failed).not.toBe(true);
      const thirdSameTurn = await h.run('wechat_send', { chat_id: 'wxid_owner', text: '超额第三条' }, ctx) as { failed?: boolean };
      expect(thirdSameTurn.failed).toBe(true);

      // 2. Owner WeChat DM #2 arrives within the SAME generationToken -> budget resets cleanly
      store.append({
        type: 'wechat.message', source: 'wechat', origin: 'external',
        ts: new Date().toISOString(), text: '[微信私聊 wxid_owner] 哥: 收到',
        senderKey: 'wxid_owner', meta: { chatId: 'wxid_owner', canTriggerLocalWrite: true },
      });
      const dm2 = await h.run('wechat_send', { chat_id: 'wxid_owner', text: '好嘞' }, ctx) as { failed?: boolean };
      expect(dm2.failed).not.toBe(true);

      // 3. wechat_history warns when self-sent media has server_id=0 (CDN upload failed)
      const hist = await h.run('wechat_history', { chat_id: 'wxid_owner', limit: 3 }, ctx) as { text: string; failed?: boolean };
      expect(hist.failed).not.toBe(true);
      expect(hist.text).toContain('媒体送达告警');
      expect(hist.text).toContain('server_id=0');
    } finally {
      await h.world.stop();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it('counts transport exceptions toward conservative mode while retaining unknown receipts', async () => {
    const h = harness();
    h.cfg.policy.bubbleGapMinMs = 0; h.cfg.policy.bubbleGapMaxMs = 0;
    const host = socialHost(h, async () => ({ text: '' }));
    (host.store as JsonlEventStore).append({ type: 'desktop-pet.message', source: 'desktop-pet', origin: 'external', ts: new Date().toISOString(), text: 'synthetic owner request', senderKey: 'owner' });
    await h.world.start(host);
    try {
      h.transport.sendMessage = async () => { throw new Error('synthetic disconnect'); };
      for (const text of ['failure one', 'failure two']) expect((await h.run('wechat_send', { chat_id: 'wxid_owner', text }) as { text: string }).text).toContain('status_unknown');
      const status = JSON.parse((await h.run('wechat_status', {}) as { text: string }).text);
      expect(JSON.stringify(status)).toContain('"conservativeMode":true');
      expect(h.receipts.listUnresolved().filter(r => r.phase === 'unknown')).toHaveLength(2);
      expect(host.store.range({ source: 'wechat' }).some(event => event.type === 'wechat.alert')).toBe(true);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('does not falsely trip conservative mode on normal SourceV3 submitted_unconfirmed receipts', async () => {
    const h = harness();
    h.cfg.policy.bubbleGapMinMs = 0; h.cfg.policy.bubbleGapMaxMs = 0;
    const host = socialHost(h, async () => ({ text: '' }));
    (host.store as JsonlEventStore).append({ type: 'desktop-pet.message', source: 'desktop-pet', origin: 'external', ts: new Date().toISOString(), text: 'synthetic owner request', senderKey: 'owner' });
    await h.world.start(host);
    try {
      h.transport.sendMessage = async (_chatId, _text, opts) => ({
        text: JSON.stringify({ status: 'submitted_unconfirmed', submitted: true, request_id: opts?.requestId }),
        structured: { status: 'submitted_unconfirmed', submitted: true, request_id: opts?.requestId },
        isError: false,
        ambiguous: true,
        requestId: opts?.requestId,
      });
      for (const text of ['normal cli one', 'normal cli two']) {
        expect((await h.run('wechat_send', { chat_id: 'wxid_owner', text }) as { text: string }).text).toContain('status_unknown');
      }
      const status = JSON.parse((await h.run('wechat_status', {}) as { text: string }).text);
      expect(JSON.stringify(status)).toContain('"conservativeMode":false');
      expect(h.receipts.listUnresolved().filter(r => r.phase === 'unknown')).toHaveLength(2);
      expect(host.store.range({ source: 'wechat' }).some(event => event.type === 'wechat.alert')).toBe(false);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('wakes for self-directed quotes and pats but ignores interactions between other members', () => {
    const policy = makePolicy(); policy.setSelfAccount('fixture-self');
    const msg = { chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false, text: '回复', quotedText: 'earlier', quotedSender: 'fixture-self' };
    expect(policy.shouldProcessInbound(msg)).toBe(true);
    expect(policy.shouldProcessInbound({ ...msg, quotedSender: 'another-member' })).toBe(false);
    expect(policy.shouldProcessInbound({ ...msg, quotedText: undefined, quotedSender: undefined, text: '“朋友”拍了拍“我”' })).toBe(true);
    expect(policy.shouldProcessInbound({ ...msg, quotedText: undefined, quotedSender: undefined, text: '“朋友”拍了拍“另一位”' })).toBe(false);

    // Live wechat-bridge pat XML carries stripped display_text="[拍一拍]" + sender_wxid=null + <patinfo>
    const patParsed = parseBridgeSsePayload(JSON.stringify({
      chat_id: '12345@chatroom',
      display_text: '[拍一拍]',
      local_id: 22,
      local_type: 266287972401,
      sender_wxid: null,
      server_id: 86621256454999026,
      message_content: '<msg><appmsg><title>"哥" 拍了拍 "曦"</title><patinfo><fromusername>wxid_friend</fromusername><pattedusername>fixture-self</pattedusername></patinfo></appmsg></msg>',
    }))!;
    expect(patParsed.text).toBe('"哥" 拍了拍 "曦"');
    expect(patParsed.senderId).toBe('wxid_friend');
    expect(patParsed.pattedTargetId).toBe('fixture-self');
    expect(policy.shouldProcessInbound(patParsed)).toBe(true);

    // Live photo/emoji records preserve localId + md5 from XML for CLI image get
    const imgParsed = parseBridgeSsePayload(JSON.stringify({
      chat_id: '12345@chatroom',
      local_id: 27,
      local_type: 3,
      message_kind: 'image',
      sender_wxid: 'wxid_friend',
      server_id: 8498189560987381904,
      message_content: '<msg><img md5="deda1d1c9fa673d407dfe5088dabc216" aeskey="abc" /></msg>',
    }))!;
    expect(imgParsed.localId).toBe('27');
    expect(imgParsed.mediaMd5).toBe('deda1d1c9fa673d407dfe5088dabc216');
    expect(new WeChatEventAnalyzer().analyze(imgParsed).media).toMatchObject({
      kind: 'image',
      localId: '27',
      md5: 'deda1d1c9fa673d407dfe5088dabc216',
    });
  });

  it('resolves calendar commitments across mornings, weeks, months and user timezones', () => {
    const base = Date.parse('2026-11-25T06:00:00+08:00');
    const due = (text: string, timestamp = base, timezone = 'Asia/Shanghai') => extractFutureCommitment({ senderId: 'fixture', text, timestamp }, timestamp, timezone)!;
    expect(new Date(due('明早答辩').dueAtMs).toISOString()).toBe('2026-11-26T01:00:00.000Z');
    expect(due('大后天面试').timeCue).toBe('大后天');
    expect(new Date(due('大后天面试').dueAtMs).toISOString()).toBe('2026-11-28T02:00:00.000Z');
    expect(new Date(due('下周一考试').dueAtMs).toISOString()).toBe('2026-11-30T02:00:00.000Z');
    expect(new Date(due('明天下午面试', Date.parse('2026-12-31T23:30:00+08:00')).dueAtMs).toISOString()).toBe('2027-01-01T07:00:00.000Z');
    expect(new Date(due('明早考试', Date.parse('2026-03-07T20:00:00-05:00'), 'America/New_York').dueAtMs).toISOString()).toBe('2026-03-08T13:00:00.000Z');
  });

  it('delivers due follow-ups once, defers quiet hours and never retries an unknown dispatch', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-25T23:30:00+08:00'));
    const h = harness(); const social = new WeChatSocialStore(join(h.dir, 'wechat', 'social-graph.sqlite'));
    let calls = 0;
    const host = socialHost(h, async () => { calls++; return { text: '答辩怎么样了？' }; });
    const first = social.scheduleCommitment('12345@chatroom', { senderId: 'friend', topic: '答辩', timeCue: '今天', sourceText: 'fixture event', dueAtMs: Date.now() - 1000 });
    try {
      await h.world.start(host); await h.world.flushDueFollowUps();
      expect(calls).toBe(0);
      vi.setSystemTime(new Date('2026-11-26T09:00:00+08:00'));
      await h.world.flushDueFollowUps();
      expect(h.sent).toHaveLength(1); expect(social.getFollowUp(first.id)?.status).toBe('sent');
      await h.world.flushDueFollowUps(); expect(h.sent).toHaveLength(1);
      vi.setSystemTime(new Date('2026-11-26T11:00:00+08:00'));
      const second = social.scheduleCommitment('12345@chatroom', { senderId: 'friend', topic: '面试', timeCue: '今天', sourceText: 'fixture event', dueAtMs: Date.now() - 1000 });
      h.transport.sendMessage = async () => { throw new Error('synthetic uncertain dispatch'); };
      await h.world.flushDueFollowUps(); expect(social.getFollowUp(second.id)?.status).toBe('unknown');
      const previousCalls = calls; await h.world.flushDueFollowUps(); expect(calls).toBe(previousCalls);
    } finally { await h.world.stop(); social.close(); rmSync(h.dir, { recursive: true, force: true }); vi.useRealTimers(); }
  });


  it('W9/W10 delivers a private photo-first turn once with all media, intent guidance and no main-session write event for external peers', async () => {
    const h = harness(); h.cfg.pacing.inboundBatchWindowMs = 30;
    const briefs: Array<Record<string, any>> = [];
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    h.transport.getImage = async () => ({ isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: png }] }) });
    const host = socialHost(h, async req => { briefs.push(JSON.parse(req.brief)); return { text: '这个颜色挺好看。' }; });
    const inbound = { chatId: 'wxid_friend', senderId: 'wxid_friend', isGroup: false, isMentionedMe: false, fromSelf: false };
    try {
      await h.world.start(host);
      h.world.acceptInbound({ ...inbound, text: '[图片]', msgType: 3, serverId: 'private-photo' });
      await new Promise(resolve => setTimeout(resolve, 20));
      h.world.acceptInbound({ ...inbound, text: '今天买了一个面包', msgType: 1 });
      h.world.acceptInbound({ ...inbound, text: '你看这个颜色', msgType: 1 });
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(briefs).toHaveLength(1);
      expect(briefs[0]).toMatchObject({ chatId: 'wxid_friend', intentMode: 'share' });
      expect(briefs[0]!.media).toEqual(expect.arrayContaining([expect.objectContaining({ server_id: 'private-photo' })]));
      expect(briefs[0]!.intentGuidance).toContain('Do not recite OCR');
      expect(host.store.range({ source: 'wechat', limit: 50 }).filter(e => e.type === 'wechat.message')).toEqual([]);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('W10 rejects model-selected stickers in serious private dialogue at the dispatch boundary', async () => {
    const h = harness(); const vault = new WeChatStickerVault(join(h.dir, 'wechat', 'sticker-vault.sqlite'));
    const file = join(h.media, 'serious.png'); writeFileSync(file, 'sticker-fixture');
    const record = vault.upsertSticker({ filePath: file, format: 'png', scope: 'global', emotionTags: ['开心'] });
    const host = socialHost(h, async () => ({ text: `希望你今晚能稍微休息一下。[STICKER:${record.id}]` }));
    try {
      await h.world.start(host);
      h.world.acceptInbound({ chatId: 'wxid_friend', senderId: 'wxid_friend', isGroup: false, isMentionedMe: false, fromSelf: false, text: '家人住院了' });
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      const out = await h.run('wechat_send', { chat_id: 'wxid_friend', image_path: file }) as { failed?: boolean; text: string };
      expect(out.failed).toBe(true); expect(h.sent).toHaveLength(1);
    } finally { await h.world.stop(); vault.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('W12 counts clean unknown submissions once per proactive turn, closes only used loops, pauses after two unanswered turns and resets on inbound', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-25T09:00:00+08:00'));
    let idle = 1500;
    const h = harness(undefined, { getDesktopSnapshot: () => ({ capturedAt: Date.now(), appName: null, category: 'unknown',
      sameAppMinutes: 0, dwellSeconds: 0, frontAppFullscreen: false, continuousCodingMinutes: 0, nowPlaying: null, idleSeconds: idle }) });
    const social = new WeChatSocialStore(join(h.dir, 'wechat', 'social-graph.sqlite'));
    const host = socialHost(h, async () => ({ text: '' }));
    h.transport.sendMessage = async (chatId, text) => { h.sent.push({ chatId, text }); return parseWeChatSendResult({ isError: false, text: '{"submitted":true,"submission_state":"submitted_unconfirmed"}' }, 'submitted'); };
    try {
      await h.world.start(host);
      social.addOpenLoop('wxid_owner', '上次买的面包味道还没聊', Date.now());
      social.addOpenLoop('wxid_friend', 'another chat cue', Date.now());
      const loop = social.listOpenLoops('wxid_owner')[0]!;
      expect(h.world.ownerHeartbeatRoute(0).channel).toBe('wechat');
      idle = 599; expect(h.world.ownerHeartbeatRoute(3600).channel).toBe('desktop'); idle = 1500;
      const result = await h.run('wechat_send', { chat_id: 'wxid_owner', text: '那个面包尝了吗？', used_open_loop_ids: [loop.id] }) as { text: string; submission?: string };
      expect(result.submission).toBe('submitted'); expect(result.text).toContain('status_unknown');
      expect(social.getProactiveState('wxid_owner')).toMatchObject({ daily_count: 1, consecutive_unanswered: 1 });
      expect(social.listOpenLoops('wxid_owner')).toEqual([]); expect(social.listOpenLoops('wxid_friend')).toHaveLength(1);
      const blocked = await h.run('wechat_send', { chat_id: 'wxid_owner', text: '再主动问一次' }) as { failed?: boolean };
      expect(blocked.failed).toBe(true); expect(h.sent).toHaveLength(1);
      vi.setSystemTime(new Date('2026-11-25T10:01:00+08:00'));
      await h.run('wechat_send', { chat_id: 'wxid_owner', text: '今天过得怎么样' });
      expect(social.getProactiveState('wxid_owner')).toMatchObject({ daily_count: 2, consecutive_unanswered: 2 });
      vi.setSystemTime(new Date('2026-11-25T14:00:00+08:00'));
      expect(h.world.ownerHeartbeatRoute(3600).channel).toBe('silent');
      h.world.acceptInbound({ chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false, isMentionedMe: false, fromSelf: false, text: '刚看到，挺好的' });
      expect(social.getProactiveState('wxid_owner')).toMatchObject({ consecutive_unanswered: 0, backoff_until: 0 });
      await vi.waitFor(() => expect(host.store.range({ source: 'wechat', limit: 20 }).some(e => e.type === 'wechat.message')).toBe(true));
    } finally { await h.world.stop(); social.close(); rmSync(h.dir, { recursive: true, force: true }); vi.useRealTimers(); }
  });

  it('W12 never initiates outreach to a new external peer but permits an eligible familiar peer without granting local writes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-25T14:00:00+08:00'));
    const h = harness(); const social = new WeChatSocialStore(join(h.dir, 'wechat', 'social-graph.sqlite'));
    try {
      await h.world.start(socialHost(h, async () => ({ text: '' })));
      const out = await h.run('wechat_send', { chat_id: 'wxid_friend', text: '主动寒暄' }) as { failed?: boolean };
      expect(out.failed).toBe(true); expect(h.sent).toHaveLength(0);
      for (let i = 0; i < 4; i++) social.recordInteraction('wxid_friend', 'wxid_friend', undefined, { isDirectOrMention: true });
      const allowed = await h.run('wechat_send', { chat_id: 'wxid_friend', text: '熟人低频问候' }) as { failed?: boolean };
      expect(allowed.failed).not.toBe(true); expect(h.sent).toHaveLength(1);
      expect(makePolicy().canTriggerLocalWrite({ chatId: 'wxid_friend', senderId: 'wxid_friend', isGroup: false })).toBe(false);
    } finally { await h.world.stop(); social.close(); rmSync(h.dir, { recursive: true, force: true }); vi.useRealTimers(); }
  });


  it('W9 publishes scoped media and following text before decoding, then suppresses pre-mention messages that arrive late', async () => {
    const h = harness();
    const briefs: Array<{ intentMode?: string; history?: Array<{ text: string }>; media?: Array<{ server_id: string }> }> = [];
    let releaseImage!: () => void;
    const imageReady = new Promise<void>(resolve => { releaseImage = resolve; });
    h.transport.getImage = async () => {
      await imageReady;
      return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' }] }) };
    };
    const host = socialHost(h, async req => {
      briefs.push(JSON.parse(req.brief));
      await new Promise(resolve => setTimeout(resolve, 60));
      return { text: '先选你更想吃的口味。' };
    });
    const now = Date.now();
    const base = { chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false };
    let imageTask: Promise<void> | undefined, textTask: Promise<void> | undefined;
    try {
      await h.world.start(host);
      imageTask = h.world.observeGroupMessage({ ...base, timestamp: now - 15000, msgType: 3, serverId: 'slow-image', text: '<msg><img /></msg>' });
      textTask = h.world.observeGroupMessage({ ...base, timestamp: now - 5000, text: '你觉得哪个好吃？' });
      const early = host.store.range({ source: 'wechat', senderKey: base.chatId });
      expect(early.some(e => e.meta?.media && (e.meta.media as { server_id?: string }).server_id === 'slow-image')).toBe(true);
      expect(early.some(e => e.text.includes('哪个好吃'))).toBe(true);
      h.world.acceptInbound({ ...base, isMentionedMe: true, timestamp: now, text: '@曦' });
      releaseImage();
      await vi.waitFor(() => expect(briefs).toHaveLength(1));
      await h.world.observeGroupMessage({ ...base, timestamp: now - 2000, text: '我在考虑买哪个' });
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 120));
      expect(briefs).toHaveLength(1); expect(h.sent).toHaveLength(1);
      expect(briefs[0]!.intentMode).toBe('question');
      expect(briefs[0]!.history?.filter(m => m.text.includes('[图片消息]') || m.text.includes('<img'))).toHaveLength(1);
    } finally { releaseImage(); await Promise.all([imageTask, textTask]); await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });


  it('strips unknown and malformed model sticker controls instead of displaying them as conversation text', async () => {
    const h = harness();
    try {
      await h.world.start(socialHost(h, async () => ({ text: '看着挺香的。[STICKER:拿出来给你看][STICKER:unknown_id]' })));
      h.world.acceptInbound({ chatId: 'wxid_friend', senderId: 'wxid_friend', isGroup: false,
        isMentionedMe: false, fromSelf: false, text: '今天吃的这个真香' });
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      expect(h.sent[0]!.text).toBe('看着挺香的。');
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=';

  it('supplies a trusted local clock across the UTC date boundary to isolated group cognition', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-24T16:30:00.000Z'));
    const h = harness(undefined, { timezone: () => 'Asia/Shanghai' });
    let received!: (value: unknown) => void;
    const clock = new Promise(resolve => { received = resolve; });
    const host = socialHost(h, async request => {
      received(JSON.parse(request.brief).currentTime);
      return { text: '' };
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await h.world.start(host);
      h.world.acceptInbound({ chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true,
        isMentionedMe: true, fromSelf: false, text: '@曦 今天几号？', timestamp: Date.now() });
      const result = await Promise.race([clock, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Cognition did not receive the clock')), 3000); })]);
      expect(result).toEqual({ iso: '2026-11-24T16:30:00.000Z', timezone: 'Asia/Shanghai', local: '2026-11-25 00:30:00' });
    } finally { if (timer) clearTimeout(timer); await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); vi.useRealTimers(); }
  });

  it.each(['cli', 'mcp'] as const)('preserves the complete multi-paragraph reply as adaptive short bubbles after clean %s submissions without claiming delivery', async backend => {
    const h = harness();
    const status = await h.transport.getStatus();
    h.transport.getStatus = async () => ({ ...status, sendBackend: backend });
    const reply = '要我我就买香辣牛肉\n梅干菜肉应该也不错\n榴莲芝士我不太敢试';
    h.transport.sendMessage = async (chatId, text) => {
      h.sent.push({ chatId, text });
      return { text: 'submitted_unconfirmed', structured: { receipt: { submitted: true, submission_state: 'submitted_unconfirmed' } }, isError: false, ambiguous: true };
    };
    const host = socialHost(h, async () => ({ text: reply }));
    try {
      await h.world.start(host);
      h.world.acceptInbound({ chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true,
        isMentionedMe: true, fromSelf: false, text: '@曦 帮我做个选择', timestamp: Date.now() });
      await vi.waitFor(() => expect(host.store.range({ source: 'wechat' }).filter(e => e.type === 'wechat.social-reply')).toHaveLength(1));
      // Group short-mode caps at 2 bubbles while preserving every clause without loss
      expect(h.sent.map(s => s.text)).toEqual(['要我我就买香辣牛肉', '梅干菜肉应该也不错 榴莲芝士我不太敢试']);
      expect(h.sent.every(s => !/[：:]$/.test(s.text))).toBe(true);
      const events = host.store.range({ source: 'wechat' }).filter(e => e.type === 'wechat.social-reply');
      expect(events[0]?.text).toBe('要我我就买香辣牛肉\n梅干菜肉应该也不错 榴莲芝士我不太敢试');
      expect(h.receipts.listUnresolved()).toHaveLength(h.sent.length);
      expect(h.receipts.listUnresolved().every(r => r.phase === 'unknown')).toBe(true);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('retrieves an inbound photo on the third attempt after a thrown error and a pending result', async () => {
    const h = harness();
    let reads = 0;
    h.transport.getImage = async () => {
      reads++;
      if (reads === 1) throw new Error('decoder temporarily unavailable');
      if (reads === 2) return { isError: false, text: '{"status":"pending"}' };
      return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: imageData }] }) };
    };
    const host = socialHost(h, async () => ({ text: '' }));
    host.log.warn = vi.fn();
    try {
      await h.world.start(host);
      await h.world.observeGroupMessage({ chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true,
        isMentionedMe: false, fromSelf: false, text: '[图片]', msgType: 3, localId: '76', serverId: '1333465901163477182', timestamp: Date.now() });
      expect(reads).toBe(3);
      const event = host.store.range({ source: 'wechat' }).find(e => e.type === 'wechat.social-message');
      expect(event?.meta?.media).toMatchObject({ server_id: '1333465901163477182', local_id: '76' });
      expect(host.log.warn).toHaveBeenCalled();
      expect((await h.run('wechat_get_image', { chat_id: '12345@chatroom', server_id: '1333465901163477182' }) as { blobs?: unknown[] }).blobs).toHaveLength(1);
      expect(reads).toBe(3);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('stops the remaining social bubbles on an unconfirmed transport error even if its text mentions submission', async () => {
    const h = harness();
    h.transport.sendMessage = async (chatId, text) => {
      h.sent.push({ chatId, text });
      return { text: 'status_unknown: submitted_unconfirmed was not established', isError: false, ambiguous: true };
    };
    const host = socialHost(h, async () => ({ text: '这里是完整回复的第一段，包含必要的解释。\n这里是后续的第二段，不应在真正未知时继续发送。' }));
    host.log.warn = vi.fn();
    host.log.debug = vi.fn();
    try {
      await h.world.start(host);
      h.world.acceptInbound({ chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true,
        isMentionedMe: true, fromSelf: false, text: '@曦 帮忙解释一下', timestamp: Date.now() });
      await vi.waitFor(() => expect(host.log.warn).toHaveBeenCalledWith('WeChat social bubble ambiguous unsubmitted abort', expect.objectContaining({ submission: 'unknown' })));
      expect(host.log.debug).not.toHaveBeenCalledWith('WeChat social bubble submitted without delivery ack (continuing)', expect.any(Object));
      expect(h.sent).toHaveLength(1);
      expect(host.store.range({ source: 'wechat' }).filter(e => e.type === 'wechat.social-reply')).toHaveLength(0);
      expect(h.receipts.listUnresolved()).toHaveLength(1);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('submits adaptive CLI short text bubbles and one separate sticker, retaining unknown receipts and sticker cooldown', async () => {
    const h = harness();
    const status = await h.transport.getStatus();
    h.transport.getStatus = async () => ({ ...status, sendBackend: 'cli' });
    const image = join(h.media, 'meme.gif');
    writeFileSync(image, Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
    const vault = new WeChatStickerVault(join(h.dir, 'wechat', 'sticker-vault.sqlite'));
    const sticker = vault.upsertSticker({ filePath: image, format: 'gif', scope: '12345@chatroom', emotionTags: ['开心'] });
    const sends: Array<{ text: string; imagePath?: string }> = [];
    h.transport.sendMessage = async (_chatId, text, options) => {
      sends.push({ text, imagePath: options?.imagePath });
      return { text: 'submitted_unconfirmed', structured: { submitted: true, status: 'submitted_unconfirmed' }, isError: false, ambiguous: true };
    };
    const reply = '你不会是冲着袋子买的吧\n不过看着确实挺好看';
    const host = socialHost(h, async () => ({ text: `${reply}[STICKER:${sticker.id}]` }));
    try {
      await h.world.start(host);
      h.world.acceptInbound({ chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true,
        isMentionedMe: true, fromSelf: false, text: '@曦 给我打打气', timestamp: Date.now() });
      await vi.waitFor(() => expect(host.store.range({ source: 'wechat' }).filter(e => e.type === 'wechat.social-reply')).toHaveLength(1));
      expect(sends).toEqual([
        { text: '你不会是冲着袋子买的吧', imagePath: undefined },
        { text: '不过看着确实挺好看', imagePath: undefined },
        { text: '', imagePath: realpathSync(image) },
      ]);
      expect(h.receipts.listUnresolved()).toHaveLength(3);
      expect(vault.recallForIntent('开心', '12345@chatroom')).toHaveLength(0);
    } finally { await h.world.stop(); vault.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('sanitizes Markdown, adapts short 4-15 char bubbles (1-4 range), splits owner private chat sends, and enforces customizable banned phrases', async () => {
    expect(sanitizeWeChatPlainText('**香辣牛肉锅盔（¥13）**很好吃，~~别买贵的~~')).toBe('香辣牛肉锅盔（¥13）很好吃，别买贵的');
    expect(sanitizeWeChatPlainText('### 推荐\n看这个 https://example.com/**keep**')).toBe('推荐\n看这个 https://example.com/**keep**');
    expect(sanitizeWeChatPlainText('```ts\nconst a = **1**;\n```\n**外面清掉**')).toBe('```ts\nconst a = **1**;\n```\n外面清掉');

    // Short single reaction stays 1 bubble; explicit short lines keep 2-15 char bubbles separate
    expect(splitOutboundBubbles('还没忙完啊', 4)).toEqual(['还没忙完啊']);
    expect(splitOutboundBubbles('真的吗\n买这个吧', 4)).toEqual(['真的吗', '买这个吧']);
    expect(splitOutboundBubbles('要我我就买香辣牛肉\n梅干菜肉应该也不错\n榴莲芝士我不太敢试', 4)).toEqual([
      '要我我就买香辣牛肉',
      '梅干菜肉应该也不错',
      '榴莲芝士我不太敢试',
    ]);
    // Long comma run-on sentence splits into natural short bubbles up to cap (2-4)
    const runOn = splitOutboundBubbles('要我我就买香辣牛肉，梅干菜肉应该也不错，榴莲芝士我不太敢试，你先买两个尝尝', 4);
    expect(runOn.length).toBeGreaterThanOrEqual(2);
    expect(runOn.length).toBeLessThanOrEqual(4);
    expect(runOn.every(b => !b.endsWith('，'))).toBe(true);
    // Respects configurable cap inside 2-4 range
    expect(splitOutboundBubbles('第一句很短\n第二句很短\n第三句很短\n第四句很短', 2)).toHaveLength(2);
    expect(splitOutboundBubbles('第一句很短\n第二句很短\n第三句很短\n第四句很短', 4)).toHaveLength(4);

    // Style prompts include default + custom banned phrases
    const cfg = readWeChatConfig({ bannedPhrases: '绝绝子,尊嘟假嘟', maxBubblesPerTurn: 4 });
    expect(cfg.bannedPhrases).toEqual(['绝绝子', '尊嘟假嘟']);
    expect(cfg.policy.maxBubblesPerTurn).toBe(4);
    const socialPrompt = buildWeChatSocialSystemPrompt({ extraBanned: cfg.bannedPhrases });
    expect(socialPrompt).toContain('可以躺了');
    expect(socialPrompt).toContain('也稳');
    expect(socialPrompt).toContain('绝绝子');
    expect(socialPrompt).toContain('3–28');
    const ownerHint = buildWeChatOwnerStyleHint(cfg.bannedPhrases);
    expect(ownerHint).toContain('可以躺了');
    expect(ownerHint).toContain('尊嘟假嘟');

    // Owner private chat wechat_send strips Markdown and auto-splits multi-line casual replies into short bubbles
    const h = harness();
    h.cfg.policy.bubbleGapMinMs = 0; h.cfg.policy.bubbleGapMaxMs = 0;
    try {
      const res = await h.run('wechat_send', {
        chat_id: 'wxid_owner',
        text: '**香辣牛肉**挺好吃的\n梅干菜肉应该也不错',
      }) as { failed?: boolean; text: string };
      expect(res.failed).not.toBe(true);
      expect(h.sent).toEqual([
        { chatId: 'wxid_owner', text: '香辣牛肉挺好吃的' },
        { chatId: 'wxid_owner', text: '梅干菜肉应该也不错' },
      ]);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }

    // Silent parenthetical stage-direction filter suppresses leaked meta-silence notes only
    expect(isWeChatSilentStageDirection('（没有新消息要回，先不说话）')).toBe(true);
    expect(isWeChatSilentStageDirection('(stay silent)')).toBe(true);
    expect(isWeChatSilentStageDirection('（暂不回复）')).toBe(true);
    expect(isWeChatSilentStageDirection('行，来一张')).toBe(false);
    expect(isWeChatSilentStageDirection('我丢，真的假的')).toBe(false);

    // Dynamic real-group style exemplar retrieval & prompt injection
    const exDir = mkdtempSync(join(tmpdir(), 'wechat-exemplar-test-'));
    try {
      const exFile = join(exDir, 'style-exemplars.json');
      writeFileSync(exFile, JSON.stringify({
        v: 1,
        naturalShortPhrases: ['我丢', '离谱', '笑死', '确实'],
        exemplars: [
          { category: 'banter', context: '朋友A: 这也太离谱了', reply: '我丢\n真的假的', bubbles: 2 },
          { category: 'care', context: '哥: 家里有点急事心情不好', reply: '怎么了\n先忙正事', bubbles: 2 },
        ],
      }));
      const store = new WeChatStyleExemplarStore(exFile);
      const banter = store.recall('这也太离谱了吧', 'chitchat', 2);
      expect(banter?.naturalShortPhrases).toContain('我丢');
      expect(banter?.exemplars[0]?.reply).toBe('我丢\n真的假的');
      const serious = store.recall('家里出急事了', 'serious', 2);
      expect(serious?.naturalShortPhrases).toEqual([]);
      expect(serious?.exemplars[0]?.reply).toBe('怎么了\n先忙正事');
      const promptWithEx = buildWeChatSocialSystemPrompt({ styleExemplars: banter });
      expect(promptWithEx).toContain('我丢');
      expect(promptWithEx).toContain('真实熟人群聊对话节奏样本');
      const localCfg = readWeChatConfig({ localStyleModelUrl: 'http://127.0.0.1:18890/v1', localStyleModelName: 'qwen-wechat-lora' });
      expect(localCfg.localStyleModelUrl).toBe('http://127.0.0.1:18890/v1');
      expect(localCfg.localStyleModelName).toBe('qwen-wechat-lora');
    } finally { rmSync(exDir, { recursive: true, force: true }); }
  });

  it.each([
    ['png', imageData],
    ['gif', 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'],
  ] as const)('learns a new inbound %s sticker with preceding context and sends it only within its chat scope', async (format, data) => {
    const retained: string[] = [];
    const h = harness(undefined, { retainSocial: text => { retained.push(text); return `source-${retained.length}`; }, socialSourceVisible: () => true });
    h.transport.getImage = async request => {
      expect(request).toMatchObject({ mediaKind: 'emoji' });
      return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: `image/${format}`, data }] }) };
    };
    const seen: Array<{ purpose?: string; precedingMessages?: string[]; media?: unknown[] }> = [];
    const host = socialHost(h, async req => {
      const brief = JSON.parse(req.brief); seen.push(brief);
      if (brief.purpose === 'learn_sticker') {
        expect(req.tools).toEqual(['wechat_get_image']);
        return { text: JSON.stringify({ ocr_text: '我不信', visual_vibe: '斜眼猫猫', emotion_tags: ['拆台'], usage_rule: '有人立早睡 flag 时轻松拆台' }) };
      }
      return { text: '' };
    });
    const msg = { chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: Date.now() };
    const vault = new WeChatStickerVault(join(h.dir, 'wechat', 'sticker-vault.sqlite'));
    try {
      await h.world.start(host);
      await h.world.observeGroupMessage({ ...msg, text: '今晚十点我一定睡觉' });
      await h.world.observeGroupMessage({ ...msg, text: '[表情包]', msgType: 47, serverId: '1234567890123456789', timestamp: Date.now() + 1 });
      expect(seen.find(b => b.purpose === 'learn_sticker')?.precedingMessages).toContain('今晚十点我一定睡觉');
      const candidates = vault.recallForIntent('拆台', msg.chatId);
      expect(candidates).toHaveLength(1); expect(candidates[0].source_document_id).toBeTruthy();
      expect(readFileSync(candidates[0].file_path).toString('base64')).toBe(data);
      expect(candidates[0].format).toBe(format);
      (host.store as JsonlEventStore).append({ type: 'desktop-pet.message', source: 'desktop-pet', origin: 'external', ts: new Date().toISOString(), text: 'synthetic send request', senderKey: 'owner' });
      expect(await h.run('wechat_send', { chat_id: msg.chatId, image_path: candidates[0].file_path })).not.toHaveProperty('failed');
      expect(vault.recallForIntent('拆台', msg.chatId)).toHaveLength(0);
    } finally { await h.world.stop(); vault.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('includes an observed group image when explicitly quoted in a later mentioned reply without fetching another chat', async () => {
    const h = harness(); const briefs: Array<{ purpose?: string; media?: Array<{ server_id: string }> }> = [];
    const reads: string[] = [];
    h.transport.getImage = async request => { reads.push(request.chatId); return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: imageData }] }) }; };
    const host = socialHost(h, async request => { briefs.push(JSON.parse(request.brief)); return { text: '' }; });
    try {
      await h.world.start(host);
      await h.world.observeGroupMessage({ chatId: '12345@chatroom', senderId: 'wxid_friend', text: '[图片]', msgType: 3,
        serverId: 'observed-image', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: Date.now() });
      h.world.acceptInbound({ chatId: '12345@chatroom', senderId: 'wxid_friend', text: '@曦 这张图片是什么？',
        quotedText: '[图片]', quotedSenderId: 'wxid_friend', quotedServerId: 'observed-image',
        isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: Date.now() + 1 });
      await vi.waitFor(() => expect(briefs.some(brief => brief.media?.some(ref => ref.server_id === 'observed-image'))).toBe(true));
      expect(reads).toEqual(['12345@chatroom']);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('blocks withdrawn sticker sources and expires withdrawn commitments without cognition or dispatch', async () => {
    const h = harness(undefined, { socialSourceVisible: () => false });
    const vault = new WeChatStickerVault(join(h.dir, 'wechat', 'sticker-vault.sqlite'));
    const social = new WeChatSocialStore(join(h.dir, 'wechat', 'social-graph.sqlite'));
    let calls = 0;
    const host = socialHost(h, async () => { calls++; return { text: 'follow up' }; });
    const image = join(h.media, 'withdrawn.png'); writeFileSync(image, 'withdrawn-source');
    vault.upsertSticker({ filePath: image, format: 'png', scope: '12345@chatroom', sourceDocumentId: 'withdrawn', emotionTags: ['吃瓜'] });
    const follow = social.scheduleCommitment('12345@chatroom', { senderId: 'friend', topic: '答辩', timeCue: '今天', sourceText: 'fixture', dueAtMs: Date.now() - 1000 }, Date.now(), 'withdrawn');
    try {
      await h.world.start(host); await h.world.flushDueFollowUps();
      expect(social.getFollowUp(follow.id)?.status).toBe('expired');
      expect(calls).toBe(0);
      const result = await h.run('wechat_sticker_search', { chat_id: '12345@chatroom', intent: '吃瓜' }) as { text: string };
      expect(JSON.parse(result.text).candidates).toEqual([]);
      expect(await h.run('wechat_send', { chat_id: '12345@chatroom', image_path: image })).toHaveProperty('failed', true);
      expect(h.sent).toEqual([]);
    } finally { await h.world.stop(); vault.close(); social.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('recovers an interrupted follow-up as unknown without retrying it after restart', async () => {
    const h = harness(); const social = new WeChatSocialStore(join(h.dir, 'wechat', 'social-graph.sqlite'));
    const item = social.scheduleCommitment('12345@chatroom', { senderId: 'friend', topic: '答辩', timeCue: '今天', sourceText: 'fixture', dueAtMs: Date.now() - 1000 });
    expect(social.claimFollowUp(item.id)).toBe(true);
    let calls = 0;
    try {
      await h.world.start(socialHost(h, async () => { calls++; return { text: 'follow up' }; }));
      await h.world.flushDueFollowUps();
      expect(social.getFollowUp(item.id)?.status).toBe('unknown'); expect(calls).toBe(0); expect(h.sent).toEqual([]);
      expect(social.scheduleCommitment(item.chatId, { senderId: item.targetSenderId, topic: item.topic, timeCue: item.timeCue, sourceText: item.sourceText, dueAtMs: item.dueAt }).id).toBe(item.id);
    } finally { await h.world.stop(); social.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('materializes scoped image bytes into the isolated Persona fork only when opted in, keeping default turns free of raw input_image', async () => {
    const h = harness();
    h.transport.getImage = async () => ({ isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: imageData }] }) });
    let captured: ForkOptions | null = null;
    const Persona = coopanionPersona(Cormini, {});
    const persona = new Persona({ memoryDir: h.dir });
    (persona as unknown as { core: CoreApi }).core = { log: { info() {}, warn() {}, error() {}, debug() {} },
      spawnFork: async (opts: ForkOptions) => { captured = opts; return '看到了'; } } as unknown as CoreApi;
    try {
      // Default isolated group turn omits raw input_image to avoid Core evidence check blocks
      const defaultResult = await persona.cognition.request({ brief: JSON.stringify({ chatId: '12345@chatroom', history: [{ text: '本群图片' }], media: [{ server_id: 'fixture-image' }] }), tools: ['wechat_get_image'] },
        { worldId: 'wechat', tools: h.world.tools().filter(t => t.name === 'wechat_get_image'), running: 1 });
      expect(defaultResult).toEqual({ text: '看到了' });
      expect(JSON.stringify((captured as ForkOptions | null)?.messages)).not.toContain('input_image');

      // Opt-in rawImageInputEnabled=true still materializes scoped image bytes without exposing World tools
      const result = await persona.cognition.request({ brief: JSON.stringify({ chatId: '12345@chatroom', rawImageInputEnabled: true, history: [{ text: '本群图片' }], media: [{ server_id: 'fixture-image' }] }), tools: ['wechat_get_image'] },
        { worldId: 'wechat', tools: h.world.tools().filter(t => t.name === 'wechat_get_image'), running: 1 });
      expect(result).toEqual({ text: '看到了' });
      const fork = captured as ForkOptions | null;
      expect(fork?.tools).toEqual([]);
      const serialized = JSON.stringify(fork?.messages);
      expect(serialized).toContain('input_image'); expect(serialized).toContain(`data:image/png;base64,${imageData}`);
      expect(serialized).toContain('本群图片');
      expect(await persona.cognition.request({ brief: '{}' }, { worldId: 'wechat', tools: h.world.tools().filter(t => t.name === 'wechat_history'), running: 1 })).toHaveProperty('error');
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('retains social facts and commitments but leaves stale water-chat only in the raw event log', async () => {
    const retained: string[] = [];
    const h = harness(undefined, { retainSocial: text => { retained.push(text); return `source-${retained.length}`; } });
    await h.world.start(socialHost(h, async () => ({ text: '' })));
    const msg = { chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: Date.now() - 30 * 60_000 };
    try {
      await h.world.observeGroupMessage({ ...msg, text: '哈哈' });
      expect(retained).toEqual([]);
      await h.world.observeGroupMessage({ ...msg, text: '我喜欢收藏小型机械钟' });
      expect(retained).toEqual(['我喜欢收藏小型机械钟']);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('cancels a reply when the conversation changes while another send holds the transport queue', async () => {
    const h = harness(); let calls = 0; let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const send = h.transport.sendMessage;
    h.transport.sendMessage = async (...args) => { if (args[1] === 'hold queue') await barrier; return send(...args); };
    const host = socialHost(h, async () => ({ text: ++calls === 1 ? 'old answer' : '' }));
    (host.store as JsonlEventStore).append({ type: 'desktop-pet.message', source: 'desktop-pet', origin: 'external', ts: new Date().toISOString(), text: 'synthetic owner request', senderKey: 'owner' });
    await h.world.start(host);
    try {
      const held = h.run('wechat_send', { chat_id: 'wxid_owner', text: 'hold queue' });
      await vi.waitFor(() => expect(h.receipts.listUnresolved().length).toBe(1));
      h.world.acceptInbound({ chatId: '12345@chatroom', senderId: 'wxid_friend', text: '@曦 old question', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: Date.now() });
      await vi.waitFor(() => expect(h.receipts.listUnresolved().some(r => r.target.surface === 'wechat' && r.target.chatId === '12345@chatroom')).toBe(true));
      for (const [i, text] of ['new topic one', 'new topic two', '先忙了'].entries()) await h.world.observeGroupMessage({
        chatId: '12345@chatroom', senderId: 'wxid_friend', text, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: Date.now() + i + 1,
      });
      release(); await held;
      await vi.waitFor(() => expect(h.receipts.listUnresolved()).toHaveLength(0));
      expect(h.sent.filter(m => m.chatId === '12345@chatroom')).toHaveLength(0);
    } finally { release(); await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('bridges WeChat ops lessons, desensitized growth digest, and social activity pulses without leaking IDs', async () => {
    const pulses: Array<{ kind: string; mood: string; highlight: string }> = [];
    const expDir = mkdtempSync(join(tmpdir(), 'wechat-exp-bridge-'));
    const expFile = join(expDir, 'operation-experiences.jsonl');
    const h = harness(undefined, {
      experienceLogFile: expFile,
      onSocialActivity: (signal) => pulses.push(signal),
      retainSocial: () => 'src-growth-1',
      socialSourceVisible: () => true,
    });
    h.cfg.policy.bubbleGapMinMs = 0; h.cfg.policy.bubbleGapMaxMs = 0;
    h.transport.getImage = async () => ({
      isError: false,
      text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: imageData }] }),
    });
    const host = socialHost(h, async (req) => {
      const brief = JSON.parse(req.brief) as { purpose?: string };
      if (brief.purpose === 'learn_sticker') {
        return { text: JSON.stringify({ ocr_text: '真香', visual_vibe: '偷笑猫猫', emotion_tags: ['调侃'], usage_rule: '有人真香打脸时调侃' }) };
      }
      return { text: '哈哈我来啦～' };
    });
    (host.store as JsonlEventStore).append({ type: 'desktop-pet.message', source: 'desktop-pet', origin: 'external', ts: new Date().toISOString(), text: 'synthetic owner request', senderKey: 'owner' });
    await h.world.start(host);
    try {
      // 1. Learn a sticker -> emits sticker_learned pulse
      await h.world.observeGroupMessage({
        chatId: '12345@chatroom', senderId: 'wxid_friend', text: '[表情包]', msgType: 47,
        serverId: '9876543210123456789', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: Date.now(),
      });
      // 2. Receive a self-directed pat -> emits pat_received & group_reply pulses
      h.world.acceptInbound({
        chatId: '12345@chatroom', senderId: 'wxid_friend', text: '“朋友”拍了拍“我”',
        isGroup: true, isMentionedMe: false, isPattedMe: true, fromSelf: false, timestamp: Date.now() + 10,
      });
      await vi.waitFor(() => expect(pulses.some(p => p.kind === 'group_reply')).toBe(true));
      expect(pulses.some(p => p.kind === 'sticker_learned')).toBe(true);
      expect(pulses.some(p => p.kind === 'pat_received')).toBe(true);

      // 3. Explicit send failure records wechat_ops lesson and is recalled in wechat_status
      h.transport.sendMessage = async () => ({ text: 'rejected by replica', isError: true, ambiguous: false });
      await h.run('wechat_send', { chat_id: 'wxid_owner', text: 'fail once' });

      const status = JSON.parse((await h.run('wechat_status', {}) as { text: string }).text) as {
        recentOpsLessons: string[];
        socialGrowthDigest: { summaryText: string | null; learnedStickers: string[]; activeContactsCount: number };
      };
      expect(status.recentOpsLessons.length).toBeGreaterThanOrEqual(1);
      expect(status.socialGrowthDigest.learnedStickers.length).toBeGreaterThanOrEqual(1);
      expect(status.socialGrowthDigest.activeContactsCount).toBeGreaterThanOrEqual(1);
      expect(status.socialGrowthDigest.summaryText).toContain('真香');
      expect(status.socialGrowthDigest.summaryText).not.toContain('12345@chatroom');
      expect(status.socialGrowthDigest.summaryText).not.toContain('wxid_friend');
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); rmSync(expDir, { recursive: true, force: true }); }
  });

  it('forwards only privacy-safe GrowthPolicies style hints into isolated wechat-social cognition', async () => {
    const h = harness();
    let captured: ForkOptions | null = null;
    const Persona = coopanionPersona(Cormini, {});
    const persona = new Persona({ memoryDir: h.dir });
    (persona as unknown as { core: CoreApi }).core = {
      log: { info() {}, warn() {}, error() {}, debug() {} },
      spawnFork: async (opts: ForkOptions) => { captured = opts; return '收到啦'; },
    } as unknown as CoreApi;
    (persona as unknown as { growthPolicies: { socialStyleHints(): string[] } }).growthPolicies = {
      socialStyleHints: () => ['Learned style preference: prefer concise, natural replies that get straight to the point.'],
    };
    try {
      const res = await persona.cognition.request(
        { brief: JSON.stringify({ chatId: '12345@chatroom', history: [{ text: '嗨' }] }), tools: [] },
        { worldId: 'wechat', tools: [], running: 1 },
      );
      expect(res).toEqual({ text: '收到啦' });
      const fork = captured as ForkOptions | null;
      expect(fork?.tools).toEqual([]);
      const systemMsg = JSON.stringify(fork?.messages[0]);
      expect(systemMsg).toContain('Learned style preference: prefer concise, natural replies');

      // When provider evidence gate blocks raw input_image parts, fall back cleanly to the text/OCR brief
      h.transport.getImage = async () => ({
        isError: false,
        text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: imageData }] }),
      });
      let attempts = 0;
      const seenMessages: string[] = [];
      (persona as unknown as { core: CoreApi }).core = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        spawnFork: async (opts: ForkOptions) => {
          attempts += 1;
          const serialized = JSON.stringify(opts.messages);
          seenMessages.push(serialized);
          if (attempts === 1) throw new Error('Provider dispatch failed', { cause: new Error('OpenCode Go request was blocked by the Core evidence check before dispatch (0)') });
          return '看到菜单上有东坡肘子锅啦～';
        },
      } as unknown as CoreApi;
      const fallbackRes = await persona.cognition.request(
        {
          brief: JSON.stringify({
            chatId: '12345@chatroom',
            rawImageInputEnabled: true,
            history: [{ text: '[图片自动识别文字]: 新品特色焖锅 | 东坡肘子 | ¥138/份' }],
            media: [{ server_id: 'menu-photo-1', ocr_text: '新品特色焖锅 | 东坡肘子 | ¥138/份' }],
          }),
          tools: ['wechat_get_image'],
        },
        { worldId: 'wechat', tools: h.world.tools().filter(t => t.name === 'wechat_get_image'), running: 1 },
      );
      expect(attempts).toBe(2);
      expect(seenMessages[0]).toContain('input_image');
      expect(seenMessages[1]).not.toContain('input_image');
      expect(seenMessages[1]).toContain('东坡肘子');
      expect(seenMessages[1]).toContain('provider-evidence-rejected');
      expect(seenMessages[1]).toContain('Do not call the photo blurry');
      expect(fallbackRes).toEqual({ text: '看到菜单上有东坡肘子锅啦～' });
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('supports natural text-first then photo-second order in groups (both merged within batch window and Engaged follow-up)', async () => {
    const h = harness();
    h.cfg.pacing.inboundBatchWindowMs = 80;
    h.cfg.policy.sendDelayMs = 0;
    const briefs: Array<{ history: Array<{ text: string }>; media: Array<{ server_id: string }> }> = [];
    const sent: string[] = [];
    h.transport.getImage = async ({ serverId }) => {
      await new Promise((r) => setTimeout(r, 40));
      return {
        isError: false,
        text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: imageData, serverId }] }),
      };
    };
    h.transport.sendMessage = async (_chat, text) => {
      sent.push(text);
      return { text: 'ok', isError: false, ambiguous: false };
    };
    const host = socialHost(h, async (req) => {
      const brief = JSON.parse(req.brief) as { history: Array<{ text: string }>; media: Array<{ server_id: string }> };
      briefs.push(brief);
      if (brief.media.some((m) => m.server_id === 'menu-followup-2')) {
        return { text: '第二张菜单我也看到啦，八味焖锅148块！' };
      }
      return { text: brief.media.length > 0 ? '看到菜单图啦，东坡肘子锅138块！' : '图还没发过来呀' };
    });
    await h.world.start(host);
    try {
      const t0 = Date.now();
      // Case 1: User sends "@曦 你看这个菜单上这个锅多少钱？" FIRST, then photo 50ms later (inside expanded imminent-media window)
      h.world.acceptInbound({
        chatId: '12345@chatroom', senderId: 'wxid_friend', senderName: '哥',
        text: '@曦 你看这个菜单上这个锅多少钱？', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t0,
      });
      await new Promise((r) => setTimeout(r, 50));
      await h.world.observeGroupMessage({
        chatId: '12345@chatroom', senderId: 'wxid_friend', senderName: '哥',
        text: '[图片]', msgType: 3, serverId: 'menu-after-text-1', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0,
      });

      await vi.waitFor(() => expect(sent.length).toBe(1), { timeout: 3_000 });
      // Should reply ONCE with the trailing photo ALREADY included in brief.media!
      expect(briefs).toHaveLength(1);
      expect(briefs[0]?.media.some((m) => m.server_id === 'menu-after-text-1')).toBe(true);
      expect(sent[0]).toContain('138');

      // Case 2: Later (after @mention already flushed), user sends ANOTHER unmentioned photo with the SAME second timestamp
      // Engaged presence must NOT drop it due to >= timestamp collision, and should auto-follow up!
      await h.world.observeGroupMessage({
        chatId: '12345@chatroom', senderId: 'wxid_friend', senderName: '哥',
        text: '[图片]', msgType: 3, serverId: 'menu-followup-2', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t0,
      });
      await vi.waitFor(() => expect(sent.length).toBe(2), { timeout: 3_000 });
      expect(briefs).toHaveLength(2);
      expect(briefs[1]?.media.some((m) => m.server_id === 'menu-followup-2')).toBe(true);
      expect(sent[1]).toContain('148');
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('maintains continuous multi-turn group dialogue without arbitrary turn/rate cutoffs, feeds self-replies as assistant history, and stays polite on @other', async () => {
    const h = harness();
    h.cfg.policy.sendDelayMs = 0;
    h.cfg.policy.bubbleGapMinMs = 0;
    h.cfg.policy.bubbleGapMaxMs = 0;
    // Deliberately set tight legacy rate ceilings to prove active human replies are NOT stalled mid-conversation
    h.cfg.policy.maxMessagesPerMinute = 2;
    h.cfg.policy.groupShortWindowPerMin = 2;
    h.cfg.policy.longWindow5MinMax = 2;

    const briefs: Array<{ activeDialogue?: boolean; history: Array<{ role: string; sender?: string; text: string }> }> = [];
    const sent: string[] = [];
    // Simulate SourceV3 submitted_unconfirmed (submitted: true, ambiguous: true) — must STILL persist Xi's reply into history!
    h.transport.sendMessage = async (_chat, text) => {
      sent.push(text);
      return {
        text: JSON.stringify({ status: 'submitted_unconfirmed', submitted: true }),
        structured: { status: 'submitted_unconfirmed', submitted: true },
        isError: false,
        ambiguous: true,
      };
    };
    let replyIdx = 0;
    const host = socialHost(h, async (req) => {
      const brief = JSON.parse(req.brief) as { activeDialogue?: boolean; history: Array<{ role: string; sender?: string; text: string }> };
      briefs.push(brief);
      replyIdx += 1;
      return { text: `第${replyIdx}句回复：一直都在听呢` };
    });
    await h.world.start(host);
    try {
      const baseTs = Date.now();
      // 1. Initial @mention opens Engaged continuous dialogue
      h.world.acceptInbound({
        chatId: '12345@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '@曦 聊聊今晚吃啥？', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: baseTs,
      });
      await vi.waitFor(() => expect(sent.length).toBe(1), { timeout: 3_000 });
      expect(briefs[0]?.activeDialogue).toBe(true);

      // 2. Message explicitly addressed to ANOTHER participant should be skipped without ending Engaged
      await h.world.observeGroupMessage({
        chatId: '12345@chatroom', senderId: 'wxid_friend', senderName: '阿明',
        text: '@小红 你今晚加班吗？', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: baseTs + 1000,
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(sent.length).toBe(1);

      // 3. Default Engaged cap allows 2 unmentioned follow-up turns without tight rate-ceiling stalls,
      // then cleanly caps & exits Engaged on the 3rd unmentioned turn so Xi never hogs group chats.
      const followUps = [
        { senderId: 'wxid_owner', senderName: '哥', text: '刚才说那个东坡肘子锅怎么样？' },
        { senderId: 'wxid_friend', senderName: '阿明', text: '我也想知道，辣不辣呀？' },
      ];
      for (let i = 0; i < followUps.length; i++) {
        const turn = followUps[i]!;
        await h.world.observeGroupMessage({
          chatId: '12345@chatroom', senderId: turn.senderId, senderName: turn.senderName,
          text: turn.text, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: baseTs + (i + 2) * 2000,
        });
        await vi.waitFor(() => expect(sent.length).toBe(i + 2), { timeout: 3_000 });
      }

      // 3rd unmentioned follow-up hits the default 2-turn Engaged cap and exits Engaged (silent when Reply Gate is off)
      await h.world.observeGroupMessage({
        chatId: '12345@chatroom', senderId: 'wxid_owner', senderName: '哥',
        text: '那还有别的锅推荐吗？', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: baseTs + 8_000,
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(sent.length).toBe(3);

      // Every follow-up after turn 1 MUST see Xi's own prior replies as role="assistant"!
      const latestHistory = briefs[briefs.length - 1]?.history ?? [];
      expect(latestHistory.some((m) => m.role === 'assistant' && m.text.includes('第1句回复'))).toBe(true);
      expect(latestHistory.some((m) => m.role === 'assistant' && m.text.includes('第2句回复'))).toBe(true);

      // Pat should now be classified as urgent (fast response, not 8-90s casual delay)
      const analyzer = new WeChatEventAnalyzer();
      const patMsg: WeChatInboundMessage = {
        chatId: '12345@chatroom', senderId: 'wxid_owner', isGroup: true, isMentionedMe: false, isPattedMe: true, fromSelf: false, text: '"哥" 拍了拍 "曦"',
      };
      const patDecision = computePacingDecision(patMsg, analyzer.analyze(patMsg), 'owner', DEFAULT_WECHAT_PACING_CONFIG, () => 0.9);
      expect(patDecision.urgency).toBe('urgent');
      expect(patDecision.delayMs).toBeLessThanOrEqual(2500);
    } finally { await h.world.stop(); rmSync(h.dir, { recursive: true, force: true }); }
  });

});


describe('authenticated WeChat CLI transport', () => {
  it('matches only a verified canonical account or its database cache suffix', () => {
    expect(matchesWeChatAccountCache('wxid_fixture_a1b2', 'wxid_fixture')).toBe(true);
    expect(matchesWeChatAccountCache('wxid_fixture', 'wxid_fixture')).toBe(true);
    expect(matchesWeChatAccountCache('wxid_someone_a1b2', 'wxid_fixture')).toBe(false);
    expect(matchesWeChatAccountCache('wxid_fixture_other', 'wxid_fixture')).toBe(false);
  });
  it('distinguishes native submission readiness from delivery verification and legacy AX denial', () => {
    expect(wechatDoctorReadiness({ query_ready: true, send_ready: false, submission_ready: true,
      checks: [{ name: 'daemon_accessibility', ok: true, detail: 'not_required: authenticated SourceV3 uses no AX/CGEvent' }] }))
      .toMatchObject({ sendBackend: 'cli', submissionReady: true, deliveryVerified: false, permissionRequired: false });
    expect(wechatDoctorReadiness({ query_ready: true, submission_ready: false, checks: [{ name: 'daemon_accessibility', ok: true, detail: 'not_required: authenticated SourceV3 uses no AX/CGEvent' }] }))
      .toMatchObject({ sendBackend: 'cli', submissionReady: false, permissionRequired: false });
    expect(wechatDoctorReadiness({ all_ok: true, query_ready: true, send_ready: false,
      checks: [{ name: 'daemon_accessibility', ok: false }] })).toMatchObject({ submissionReady: false, permissionRequired: true, sendBackend: 'mcp' });
  });

  it('never treats native submission or permission rejection as delivery', () => {
    expect(parseWeChatSendResult({ text: '{}', isError: false }, 'attempt')).toMatchObject({ ambiguous: true });
    expect(parseWeChatSendResult({ text: JSON.stringify({ status: 'submitted', submitted: true }), isError: false }, 'attempt'))
      .toMatchObject({ ambiguous: true, isError: false });
    expect(parseWeChatSendResult({ text: JSON.stringify({ status: 'rejected', reason: 'needs_permissions', submitted: false }), isError: false }, 'attempt'))
      .toMatchObject({ ambiguous: false, isError: true });
  });

  it('continues distinct bubbles only on structured accepted submission evidence', () => {
    const base = { text: 'submitted_unconfirmed {"submitted":true}', isError: false, ambiguous: true };
    expect(isWeChatSubmissionAccepted(base)).toBe(false);
    expect(isWeChatSubmissionAccepted({ ...base, structured: { submitted: false, status: 'unknown' } })).toBe(false);
    expect(isWeChatSubmissionAccepted({ ...base, structured: { submitted: true, status: 'failed' } })).toBe(false);
    expect(isWeChatSubmissionAccepted({ ...base, isError: true, structured: { submitted: true } })).toBe(false);
    expect(isWeChatSubmissionAccepted({ ...base, structured: { receipt: { submitted: true, submission_state: 'submitted_unconfirmed' } } })).toBe(true);
  });

  it('redacts media credentials, URLs, message XML and local paths from failure diagnostics', () => {
    const fields = sanitizeWeChatMediaError({ code: 7, stderr: 'download failed: {"token":"json-secret", "authorization":"Bearer bearer-secret"} aeskey="secret-key" token=private-token https://emoji.qpic.cn/private?token=private-token /Users/example/private.gif <msg><emoji aeskey="xml-key"/></msg>' });
    expect(fields.exitCode).toBe(7);
    expect(fields.summary.length).toBeLessThanOrEqual(160);
    expect(fields.summary).toContain('download failed');
    for (const secret of ['json-secret', 'bearer-secret', 'secret-key', 'private-token', 'xml-key', 'qpic.cn', '/Users/']) expect(fields.summary).not.toContain(secret);
  });

  async function cliHarness(mode: 'unknown' | 'mismatch' | 'reject' | 'interrupted') {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-cli-test-'));
    const command = join(dir, 'wechat-fixture');
    const trace = join(dir, 'calls.jsonl');
    writeFileSync(command, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2); const value = key => args[args.indexOf(key) + 1];
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\n');
const mode = ${JSON.stringify(mode)};
if (args.includes('send-receipt')) console.log(JSON.stringify({account_id:'replica-account',receipt:{submitted:true,sent:true,verified:false,submission_state:'submitted_unconfirmed',request_id:value('--request-id')}}));
else if (mode==='interrupted' && !args.includes('--dry-run')) process.exit(1);
else if (args.includes('--dry-run')) console.log(JSON.stringify({ok:true,dry_run:true,expected_account:mode==='mismatch'?'different-account':'replica-account',resolved_wxid:'wxid_owner'}));
else console.log(JSON.stringify(mode==='reject'?{status:'rejected',submitted:false,reason:'needs_permissions',request_id:value('--request-id')}:{status:'submitted_unconfirmed',submitted:true,request_id:value('--request-id')}));
`);
    chmodSync(command, 0o700);
    const transport = new WeChatUseStdioTransport(() => ({ cliCommand: command, readMcpCommand: 'unused-read', sendMcpCommand: 'unused-send',
      replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000 }));
    return { dir, transport, calls: () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]) };
  }

  it('binds native file sending to the preflight account, exact recipient and stable request ID', async () => {
    const h = await cliHarness('unknown');
    try {
      const result = await h.transport.sendMessage('wxid_owner', '', { backend: 'cli', expectedAccount: 'replica-account', requestId: 'stable-attempt', filePath: '/synthetic/media.txt' });
      expect(result).toMatchObject({ isError: false, ambiguous: true, requestId: 'stable-attempt' });
      const calls = h.calls(); expect(calls).toHaveLength(2);
      for (const args of calls) {
        expect(args).not.toContain('--account');
        expect(args[args.indexOf('--wxid') + 1]).toBe('wxid_owner');
        expect(args[args.indexOf('--request-id') + 1]).toBe('stable-attempt');
        expect(args[args.indexOf('--bundle-id') + 1]).toBe('com.tencent.xinWeChat419WechatUse');
      }
      expect(calls[0]).toContain('--dry-run'); expect(calls[1]).not.toContain('--dry-run');
      expect(calls[1]).toContain('--file');
    } finally { await h.transport.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('queries the original receipt after CLI interruption without resending', async () => {
    const h = await cliHarness('interrupted');
    try {
      expect(await h.transport.sendMessage('wxid_owner', 'hello', { backend: 'cli', expectedAccount: 'replica-account', requestId: 'original-attempt' }))
        .toMatchObject({ ambiguous: true, isError: false, requestId: 'original-attempt' });
      const calls = h.calls(); expect(calls).toHaveLength(3);
      expect(calls[2]?.[0]).toBe('send-receipt');
      expect(calls[2]).not.toContain('--bundle-id');
      expect(calls[2]).toContain('original-attempt');
    } finally { await h.transport.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('does not dispatch if preflight resolves a different account', async () => {
    const h = await cliHarness('mismatch');
    try {
      expect(await h.transport.sendMessage('wxid_owner', 'hello', { backend: 'cli', expectedAccount: 'replica-account', requestId: 'attempt' }))
        .toMatchObject({ isError: true, ambiguous: false });
      expect(h.calls()).toHaveLength(1);
    } finally { await h.transport.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('serializes concurrent CLI send and image-get calls so LLDB attaches never collide, and tolerates leading warning lines before JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-cli-mutex-test-'));
    const command = join(dir, 'wechat-mutex-fixture');
    const trace = join(dir, 'events.jsonl');
    const imgPath = join(dir, 'decoded.png');
    writeFileSync(imgPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'));
    writeFileSync(command, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const op = args.includes('image') ? 'image' : (args.includes('--dry-run') ? 'dry-run' : 'send');
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ phase: 'start', op, at: Date.now() }) + '\n');
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ phase: 'end', op, at: Date.now() }) + '\n');
  if (op === 'image') {
    console.log('[profile] 签发时间晚于本机时间\n' + JSON.stringify({ absolutePath: ${JSON.stringify(imgPath)}, mime: 'image/png' }));
  } else if (op === 'dry-run') {
    console.log('warning: profile API unreachable\n' + JSON.stringify({ ok: true, dry_run: true, expected_account: 'replica-account', resolved_wxid: 'wxid_owner' }));
  } else {
    console.log(JSON.stringify({ status: 'submitted_unconfirmed', submitted: true, request_id: 'mutex-req' }));
  }
}, 40);
`);
    chmodSync(command, 0o700);
    const transport = new WeChatUseStdioTransport(() => ({
      cliCommand: command, readMcpCommand: 'unused-read', sendMcpCommand: 'unused-send',
      replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
    }));
    try {
      const [sendRes, imgRes] = await Promise.all([
        transport.sendMessage('wxid_owner', 'hi', { backend: 'cli', expectedAccount: 'replica-account', requestId: 'mutex-req' }),
        transport.getImage({ chatId: '12345@chatroom', localId: '57', serverId: '8778387126702922479' }),
      ]);
      expect(sendRes).toMatchObject({ isError: false, ambiguous: true, requestId: 'mutex-req' });
      expect(imgRes.isError).toBe(false);
      expect(imgRes.text).toContain('image/png');
      const events = readFileSync(trace, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { phase: string; op: string; at: number });
      // Every CLI invocation must finish ('end') before the next one starts ('start') — zero LLDB overlap!
      for (let i = 0; i < events.length; i += 2) {
        expect(events[i]?.phase).toBe('start');
        expect(events[i + 1]?.phase).toBe('end');
        expect(events[i + 1]?.op).toBe(events[i]?.op);
      }
      const sendEnd = events.find(e => e.phase === 'end' && e.op === 'send')!;
      const imageStart = events.find(e => e.phase === 'start' && e.op === 'image')!;
      expect(imageStart.at - sendEnd.at).toBeGreaterThanOrEqual(500);
    } finally { await transport.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('extracts emoji encrypturl/cdnurl/aeskey from XML and decrypts allowlisted CDN sticker with strict MD5 verification', async () => {
    const analyzer = new WeChatEventAnalyzer();
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
    const expectedMd5 = createHash('md5').update(pngBytes).digest('hex');
    const aesKey = '4d7cc7e20f444cd8adfc3a0c9b849254';
    const keyBuf = Buffer.from(aesKey, 'hex');
    const cipher = createCipheriv('aes-128-cbc', keyBuf, keyBuf);
    const encryptedBytes = Buffer.concat([cipher.update(pngBytes), cipher.final()]);

    const xml = `<msg><emoji md5="${expectedMd5}" cdnurl="http://vweixinf.tc.qq.com/110/20401/stodownload?m=${expectedMd5}&amp;ef=1" encrypturl="http://vweixinf.tc.qq.com/110/20402/stodownload?m=enc&amp;ef=2" aeskey="${aesKey}"></emoji></msg>`;
    const parsed = analyzer.analyze({
      chatId: '12345678901@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false,
      text: xml, msgType: 47, serverId: '3445484242610763160', localId: '84',
    });
    expect(parsed.media?.kind).toBe('emoji');
    expect(parsed.media?.md5).toBe(expectedMd5);
    expect(parsed.media?.emojiAesKey).toBe(aesKey);
    expect(parsed.media?.emojiEncryptUrl).toBe('http://vweixinf.tc.qq.com/110/20402/stodownload?m=enc&ef=2');
    expect(parsed.media?.emojiCdnUrl).toBe(`http://vweixinf.tc.qq.com/110/20401/stodownload?m=${expectedMd5}&ef=1`);

    // Anti-SSRF host allowlist fence
    expect(isAllowedWeChatStickerCdnUrl('http://vweixinf.tc.qq.com/110/20402/stodownload')).not.toBeNull();
    expect(isAllowedWeChatStickerCdnUrl('http://127.0.0.1/stodownload')).toBeNull();
    expect(isAllowedWeChatStickerCdnUrl('https://evil.example.com/stodownload')).toBeNull();
    expect(isAllowedWeChatStickerCdnUrl('http://vweixinf.tc.qq.com:8080/stodownload')).toBeNull();

    // Decryption + MD5 match succeeds via encrypturl
    const mockFetch = vi.fn(async () => new Response(encryptedBytes, { status: 200 })) as unknown as typeof fetch;
    const okRes = await fetchWeChatStickerFromCdn({
      md5: expectedMd5,
      encryptUrl: parsed.media?.emojiEncryptUrl,
      aesKey: parsed.media?.emojiAesKey,
      cdnUrl: parsed.media?.emojiCdnUrl,
      fetchImpl: mockFetch,
    });
    expect(okRes.isError).toBe(false);
    expect(okRes.text).toContain('image/png');
    expect(okRes.text).toContain(pngBytes.toString('base64'));

    // Tampered payload fails strict MD5 check
    const badFetch = vi.fn(async () => new Response(Buffer.from('not-a-valid-sticker'), { status: 200 })) as unknown as typeof fetch;
    const badRes = await fetchWeChatStickerFromCdn({
      md5: expectedMd5,
      cdnUrl: parsed.media?.emojiCdnUrl,
      fetchImpl: badFetch,
    });
    expect(badRes.isError).toBe(true);

    // Real wechat-use v1.19.31 SourceV3 send output nests submitted/submission_state under `diagnostic`
    // and exits non-zero (res.isError=true, ok=false) because remote delivery ack is unconfirmed.
    const v119Result = parseWeChatSendResult({
      isError: true,
      text: JSON.stringify({
        ok: false,
        account_id: 'wxid_auqjw5uywjud19',
        diagnostic: {
          account_id: 'wxid_auqjw5uywjud19',
          delivered_verified: false,
          reason: null,
          request_id: 'req-diag-1',
          sent: true,
          submission_state: 'submitted_unconfirmed',
          submitted: true,
          verified: false,
        },
      }),
    }, 'req-diag-1');
    expect(v119Result.isError).toBe(false);
    expect(v119Result.ambiguous).toBe(true);
    expect(isWeChatSubmissionAccepted(v119Result)).toBe(true);
  });

  it('backfills transient failed inbound image into history while keeping unquoted plain-text mediaRefs empty and binding explicitly quoted svrid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-img-hydrate-test-'));
    const origFetch = globalThis.fetch;
    try {
      const pngBytes = Buffer.concat([
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'),
        Buffer.alloc(320, 1),
      ]);
      let imageCalls = 0;
      const briefs: Array<{ media?: Array<{ server_id?: string; caption?: string }>; history?: Array<{ text: string }> }> = [];
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: '主题：特色焖锅菜单\n关键价格与优惠条件：东坡肘子锅 ¥138，第二份半价 ¥69' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async () => {
          imageCalls += 1;
          // First 4 attempts (initial observeGroupMessage + 3 retries) fail transiently; later backfill succeeds!
          if (imageCalls <= 4) return { isError: true, text: 'snapshot capture boundary refused: snapshot native operation busy' };
          return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') }] }) };
        }),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async () => ({ isError: false, ambiguous: true, requestId: 'r1', text: '{"status":"submitted_unconfirmed","submitted":true}' })),
        close: vi.fn(async () => undefined),
      };
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({ platformWrites: () => true, imageGeneration: () => true, imageSaving: () => true,
          mediaUpload: () => true, computerInput: () => true, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        getVisionEndpoint: () => ({ baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' }),
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          policy: {
            allowedPrivateUsers: ['wxid_owner'], ownerIds: ['wxid_owner'], allowedGroupChats: ['12345678901@chatroom'],
            requireGroupMention: true, maxMessagesPerMinute: 10, privateShortWindowPerMin: 10, groupShortWindowPerMin: 7,
            sendDelayMs: 0, requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false, inboundBatchWindowMs: 10 },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG, quietHoursStart: '07:59', quietHoursEnd: '07:59' },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      await world.start({
        store,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        pushEvent: async (ev: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...ev, origin: ev.origin ?? 'external', blobs: undefined }),
        cognition: {
          enabled: () => true,
          request: async (req: { brief: string }) => {
            briefs.push(JSON.parse(req.brief));
            return { text: '已看到图里的内容' };
          },
        },
      } as unknown as WorldHost);
      try {
        // 1. Observed image fails initially (transient busy) -> stored as raw <img> XML
        await world.observeGroupMessage({
          chatId: '12345678901@chatroom', groupId: '12345678901@chatroom', senderId: 'wxid_owner', senderName: '哥',
          isGroup: true, isMentionedMe: false, fromSelf: false,
          text: '<msg><img aeskey="abc" md5="0cdf7e93f4fa1b4010335beea78e68e3" /></msg>',
          msgType: 3, serverId: '1558390372236573570', localId: '87', timestamp: Date.now(),
        });
        // 2. First pure-text @mention turn backfills the failed image into history, without leaking stale mediaRefs
        world.acceptInbound({
          chatId: '12345678901@chatroom', groupId: '12345678901@chatroom', senderId: 'wxid_owner', senderName: '哥',
          isGroup: true, isMentionedMe: true, fromSelf: false,
          text: '@曦 看看图里价格', msgType: 1, serverId: '1558390372236573571', timestamp: Date.now() + 10,
        });
        await vi.waitFor(() => expect(briefs.length).toBeGreaterThanOrEqual(1));
        expect(briefs[0]?.history?.some((h) => h.text.includes('东坡肘子锅 ¥138'))).toBe(true);
        expect(briefs[0]?.history?.some((h) => h.text.includes('<msg><img'))).toBe(false);
        expect(briefs[0]?.media ?? []).toHaveLength(0);

        // 3. Second unquoted pure-text @mention still sees visual summary in history, with empty mediaRefs
        world.acceptInbound({
          chatId: '12345678901@chatroom', groupId: '12345678901@chatroom', senderId: 'wxid_owner', senderName: '哥',
          isGroup: true, isMentionedMe: true, fromSelf: false,
          text: '@曦 再确认下那张图里的第二个价格', msgType: 1, serverId: '1558390372236573572', timestamp: Date.now() + 20,
        });
        await vi.waitFor(() => expect(briefs.length).toBeGreaterThanOrEqual(2));
        expect(briefs[1]?.history?.some((h) => h.text.includes('第二份半价 ¥69'))).toBe(true);
        expect(briefs[1]?.media ?? []).toHaveLength(0);

        // 4. Explicit quote referencing the exact svrid binds that image into mediaRefs & quote text
        world.acceptInbound({
          chatId: '12345678901@chatroom', groupId: '12345678901@chatroom', senderId: 'wxid_owner', senderName: '哥',
          isGroup: true, isMentionedMe: true, fromSelf: false,
          text: '@曦 就看这张图', quotedText: '[图片]', quotedSender: '哥', quotedSenderId: 'wxid_owner',
          quotedServerId: '1558390372236573570', msgType: 1, serverId: '1558390372236573573', timestamp: Date.now() + 30,
        });
        await vi.waitFor(() => expect(briefs.length).toBeGreaterThanOrEqual(3));
        expect(briefs[2]?.media?.some((m) => m.server_id === '1558390372236573570')).toBe(true);
        expect(briefs[2]?.history?.some((h) => h.text.includes('[引用 哥：「[图片: 主题：特色焖锅菜单'))).toBe(true);
      } finally {
        await world.stop();
      }
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WeChat Phase 6 W9–W12 contracts', () => {
  const base: WeChatInboundMessage = { chatId: 'group_a@chatroom', senderId: 'a', isGroup: true,
    isMentionedMe: true, fromSelf: false, text: '第一句' };

  it('W9 keeps speaker clocks independent and merges three fragments plus an image into one complete turn', () => {
    vi.useFakeTimers();
    const turns: Array<{ message: WeChatInboundMessage; count: number }> = [];
    const batcher = new InboundMessageBatcher(() => 3000, (message, count) => turns.push({ message, count }));
    try {
      batcher.enqueue(base);
      vi.advanceTimersByTime(1000);
      batcher.enqueue({ ...base, text: '<img/>', msgType: 3, serverId: 'image-a' });
      batcher.enqueue({ ...base, senderId: 'b', text: 'B的独立发言' });
      vi.advanceTimersByTime(1000);
      batcher.enqueue({ ...base, text: '第二句' });
      vi.advanceTimersByTime(1000);
      batcher.enqueue({ ...base, text: '第三句' });
      vi.advanceTimersByTime(1000);
      expect(turns.map(t => t.message.senderId)).toEqual(['b']);
      vi.advanceTimersByTime(3999);
      expect(turns).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(turns[1]!.count).toBe(4);
      expect(turns[1]!.message.turnMessages?.find(m => m.serverId === 'image-a')).toBeDefined();
      expect(turns[1]!.message.text).toContain('第三句');
    } finally { batcher.clearAll(); vi.useRealTimers(); }
  });

  it('W9 retains the 12-second starvation bound and private 4.5-second media window', () => {
    vi.useFakeTimers();
    const turns: WeChatInboundMessage[] = [];
    const batcher = new InboundMessageBatcher(() => 2500, message => turns.push(message));
    try {
      const privateMessage = { ...base, chatId: 'peer', isGroup: false, msgType: 3 };
      batcher.enqueue(privateMessage);
      vi.advanceTimersByTime(4499); expect(turns).toHaveLength(0);
      vi.advanceTimersByTime(1); expect(turns).toHaveLength(1);
      batcher.enqueue(base);
      for (let i = 0; i < 5; i++) { vi.advanceTimersByTime(2000); batcher.enqueue(base); }
      vi.advanceTimersByTime(2000); expect(turns).toHaveLength(2);
    } finally { batcher.clearAll(); vi.useRealTimers(); }
  });

  it.each([
    ['住院了，你看这张图多少钱？', true, 'serious'], ['这两个哪个好？', true, 'question'], ['猜猜我这个买的啥', true, 'question'], ['这是什么', true, 'question'],
    ['今天买了面包', true, 'share'], ['新照片', true, 'share'], ['晚安', false, 'chitchat'],
  ])('W10 classifies %s with priority', (text, media, expected) => {
    expect(classifyWeChatIntent(String(text), Boolean(media))).toBe(expected);
  });

  it('W11 migrates a legacy vault idempotently, imports ten distinct assets, and preserves pinned scope and tone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase6-import-'));
    const dbPath = join(dir, 'vault.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE wechat_stickers (id TEXT PRIMARY KEY, file_path TEXT NOT NULL, format TEXT NOT NULL,
      xml_md5 TEXT, ocr_text TEXT, visual_vibe TEXT, emotion_tags TEXT, usage_rule TEXT, scope TEXT NOT NULL,
      source_sender_id TEXT, last_used_at INTEGER, use_count INTEGER DEFAULT 0)`);
    db.close();
    let vault = new WeChatStickerVault(dbPath);
    const folder = join(dir, 'workspace', 'stickers', 'global', '开心');
    mkdirSync(folder, { recursive: true });
    try {
      for (let i = 0; i < 10; i++) {
        const bytes = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'), Buffer.from(String(i))]);
        writeFileSync(join(folder, `${i}.png`), bytes);
      }
      writeFileSync(join(folder, '0.json'), JSON.stringify({ tone_level: 'sarcastic', emotion_tags: ['开心'], usage_rule: '熟人轻松接梗' }));
      writeFileSync(join(folder, 'invalid.png'), 'invalid');
      symlinkSync(join(dir, 'vault.sqlite'), join(folder, 'escape.png'));
      const result = await vault.importGlobalDirectory(dir, async () => '开心');
      expect(result).toEqual({ imported: 10, rejected: 2 });
      expect(vault.count()).toBe(10);
      expect((await vault.importGlobalDirectory(dir, async () => '开心')).imported).toBe(10);
      expect(vault.count()).toBe(10);
      expect(vault.listByScope('peer', 20).every(record => record.scope === 'global' && record.pinned)).toBe(true);
      vault.close(); vault = new WeChatStickerVault(dbPath);
      expect(vault.count()).toBe(10);
      expect(vault.recallForIntent('开心', 'peer', { intentMode: 'serious' })).toEqual([]);
      expect(vault.recallForIntent('开心', 'peer', { limit: 5, random: () => 0 }).every(record => record.tone_level === 'mild')).toBe(true);
      const selected = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const candidate = vault.recallForIntent('开心', 'peer', { random: () => 0 })[0]!;
        selected.add(candidate.id); vault.markUsed(candidate.id, 'peer');
        expect(vault.getById(candidate.id)?.last_global_used_at).not.toBeNull();
      }
      expect(selected.size).toBe(3);
      vault.upsertSticker({ filePath: join(dir, 'group-only.png'), format: 'png', scope: 'secret@chatroom', emotionTags: ['开心'] });
      expect(vault.recallForIntent('开心', 'peer', { limit: 5 }).every(record => record.scope === 'peer' || record.scope === 'global')).toBe(true);
    } finally { vault.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('W12 persists per-chat cooldown, quota, energy and unanswered backoff across reopen and clears backoff on inbound', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase6-state-'));
    const path = join(dir, 'social.sqlite');
    let store = new WeChatSocialStore(path);
    const cfg = () => ({ ...DEFAULT_WECHAT_PROACTIVE_CONFIG });
    const firstAt = new Date(2026, 10, 25, 9);
    let engine = new WeChatProactiveEngine(cfg, store);
    try {
      engine.recordOwnerProactive(firstAt, 'owner');
      expect(engine.state('owner').backoff_until).toBe(firstAt.getTime() + 60 * 60_000);
      store.close(); store = new WeChatSocialStore(path); engine = new WeChatProactiveEngine(cfg, store);
      expect(engine.canProactivelyMessageOwner(new Date(firstAt.getTime() + 30 * 60_000), 'owner').allowed).toBe(false);
      expect(engine.state('owner')).toMatchObject({ daily_count: 1, consecutive_unanswered: 1, energy_level: 0.85 });
      const secondAt = new Date(firstAt.getTime() + 61 * 60_000);
      engine.recordOwnerProactive(secondAt, 'owner');
      expect(engine.state('owner').backoff_until).toBe(secondAt.getTime() + 120 * 60_000);
      expect(engine.canProactivelyMessageOwner(new Date(2026, 10, 25, 14), 'owner').allowed).toBe(false);
      expect(engine.canProactivelyMessageOwner(new Date(2026, 10, 25, 14), 'owner', true).allowed).toBe(true);
      expect(engine.canProactivelyMessageOwner(new Date(2026, 10, 25, 23, 30), 'owner', true).allowed).toBe(false);
      engine.recordInbound('owner');
      expect(engine.state('owner')).toMatchObject({ consecutive_unanswered: 0, backoff_until: 0, daily_count: 2 });
      expect(engine.canProactivelyMessageOwner(new Date(2026, 10, 25, 14), 'owner').allowed).toBe(true);
      expect(engine.state('other').daily_count).toBe(0);
      engine.recordGroupIcebreaker('group', firstAt);
      store.close(); store = new WeChatSocialStore(path); engine = new WeChatProactiveEngine(cfg, store);
      expect(engine.state('group')).toMatchObject({ daily_count: 1, consecutive_unanswered: 1 });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('W12 scores all Heartflow dimensions and keeps serious or single-speaker activity silent', () => {
    const store = new WeChatSocialStore(':memory:');
    const engine = new WeChatProactiveEngine(() => DEFAULT_WECHAT_PROACTIVE_CONFIG, store);
    const now = new Date(2026, 10, 25, 20, 30);
    const samples = [
      { senderId: 'a', text: '今天买了面包', mediaKind: 'image', timestamp: now.getTime() },
      { senderId: 'b', text: '你看这个哪个好？', timestamp: now.getTime() },
      { senderId: 'c', text: '咖啡配面包', timestamp: now.getTime() },
    ];
    try {
      const verdict = engine.evaluateGroupIcebreaker('group', samples, now);
      expect(verdict.allowed).toBe(true); expect(verdict.matchedTopics).toContain('面包');
      expect(verdict.heartflow?.total).toBeGreaterThanOrEqual(60);
      expect(verdict.heartflow?.timing).toBe(15);
      expect(engine.evaluateGroupIcebreaker('group', samples.map(m => ({ ...m, senderId: 'a' })), now).allowed).toBe(false);
      expect(engine.evaluateGroupIcebreaker('group', [...samples, { senderId: 'd', text: '家人生病住院了', timestamp: now.getTime() }], now).allowed).toBe(false);
    } finally { store.close(); }
  });

  it('W12 caps open loops at three, deduplicates, expires at 48h and fences scope and withdrawn sources across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase6-loops-'));
    const path = join(dir, 'social.sqlite'); let store = new WeChatSocialStore(path);
    const now = Date.now();
    try {
      for (let i = 0; i < 4; i++) store.addOpenLoop('peer', `还没聊完${i}`, now + i, `source-${i}`);
      store.addOpenLoop('peer', '还没聊完3', now + 10, 'source-3');
      expect(store.listOpenLoops('peer', now + 20)).toHaveLength(3);
      expect(store.listOpenLoops('other', now + 20)).toEqual([]);
      expect(store.listOpenLoops('peer', now + 20, id => id !== 'source-3')).toHaveLength(2);
      store.close(); store = new WeChatSocialStore(path);
      const loop = store.listOpenLoops('peer', now + 20)[0]!;
      store.closeOpenLoop(loop.id, 'other'); expect(store.listOpenLoops('peer', now + 20)).toHaveLength(3);
      store.closeOpenLoop(loop.id, 'peer'); expect(store.listOpenLoops('peer', now + 20)).toHaveLength(2);
      expect(store.listOpenLoops('peer', now + 49 * 3_600_000)).toEqual([]);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('Stage-2 Style-Rewriter router bypasses serious/long/structured turns and enforces post-rewrite safety guards', async () => {
    // 1. Deterministic routing gate
    expect(decideWeChatStyleRewriteRoute({ draftText: '出啥事了，先稳住', intentMode: 'serious' })).toEqual({
      action: 'bypass',
      reason: 'serious_intent',
    });
    expect(decideWeChatStyleRewriteRoute({ draftText: '行啊', intentMode: 'chitchat' })).toEqual({
      action: 'bypass',
      reason: 'already_short',
    });
    expect(decideWeChatStyleRewriteRoute({ draftText: '看看 https://example.com 这个链接', intentMode: 'question' })).toEqual({
      action: 'bypass',
      reason: 'technical_content',
    });
    expect(decideWeChatStyleRewriteRoute({ draftText: '{\"text\":\"好的\",\"used_open_loop_ids\":[\"l1\"]}', intentMode: 'chitchat' })).toEqual({
      action: 'bypass',
      reason: 'structured_json',
    });
    expect(decideWeChatStyleRewriteRoute({ draftText: '[STICKER:stk_1]', intentMode: 'chitchat' })).toEqual({
      action: 'bypass',
      reason: 'pure_sticker',
    });
    const casualRoute = decideWeChatStyleRewriteRoute({
      draftText: '我觉得杨枝甘露不错，比较清爽不腻。[STICKER:stk_1]',
      intentMode: 'question',
    });
    expect(casualRoute).toEqual({
      action: 'rewrite',
      cleanDraft: '我觉得杨枝甘露不错，比较清爽不腻。',
      stickerTag: '[STICKER:stk_1]',
    });

    // 2. Post-rewrite safety guard
    expect(validateWeChatStyleRewrite('杨枝甘露不错，清爽不腻。', '杨枝甘露吧\n清爽点不腻。')).toEqual({
      accepted: true,
      cleanedText: '杨枝甘露吧\n清爽点不腻',
    });
    expect(validateWeChatStyleRewrite('辛苦了早点睡', '[大哭]\n[大哭]').accepted).toBe(false);
    expect(validateWeChatStyleRewrite('好的我知道了', '好\n好\n好').accepted).toBe(false);
    expect(validateWeChatStyleRewrite('明天8点15分记得集合', '明天早点集合').accepted).toBe(false);
    expect(validateWeChatStyleRewrite('这件外套挺好看的', '闭眼冲就完了').accepted).toBe(false);
    expect(validateWeChatStyleRewrite('来不及了别赶了', '来得及快去').accepted).toBe(false);

    // 3. End-to-end router preserves [STICKER:id] and falls back cleanly on guard reject or HTTP failure
    const okFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '杨枝甘露吧\n清爽点不腻。' } }],
    }), { status: 200 })) as unknown as typeof fetch;
    const rewritten = await rewriteWeChatStyleWithLocalRouter({
      draftText: '杨枝甘露不错，比较清爽不腻。[STICKER:stk_1]',
      baseUrl: 'http://127.0.0.1:18890/v1',
      model: 'wechat-rewriter-v3',
      intentMode: 'question',
      lastUserText: '哥: 奶茶买哪个好',
      fetchImpl: okFetch,
    });
    expect(rewritten.rewritten).toBe(true);
    expect(rewritten.route).toBe('rewritten');
    expect(rewritten.text).toBe('杨枝甘露吧\n清爽点不腻[STICKER:stk_1]');

    const badFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '[大哭]\n[大哭]\n[大哭]' } }],
    }), { status: 200 })) as unknown as typeof fetch;
    const fallback = await rewriteWeChatStyleWithLocalRouter({
      draftText: '辛苦了，早点休息吧。',
      baseUrl: 'http://127.0.0.1:18890/v1',
      intentMode: 'chitchat',
      fetchImpl: badFetch,
    });
    expect(fallback.rewritten).toBe(false);
    expect(fallback.route).toBe('fallback');
    expect(fallback.text).toBe('辛苦了，早点休息吧。');

    // 4. Emergency crash / serious keywords trigger deterministic serious bypass
    expect(classifyWeChatIntent('刚听说家里亲戚出车祸了，我现在整个人都懵了')).toBe('serious');
    expect(decideWeChatStyleRewriteRoute({
      draftText: '赶紧先问清楚人有没有事',
      intentMode: classifyWeChatIntent('刚听说家里亲戚出车祸了，我现在整个人都懵了'),
    })).toEqual({ action: 'bypass', reason: 'serious_intent' });
  });

  it('marks owner WeChat DM events with dependencyOrigin=user-input so main session evidence gate never deadlocks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-owner-evidence-'));
    try {
      const pushed: Array<{ event: { type: string; dependencyOrigin?: string }; opts?: unknown }> = [];
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async () => ({ isError: true, text: 'none' })),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async () => ({ isError: false, ambiguous: false, requestId: 'r1', text: 'ok' })),
        close: vi.fn(async () => undefined),
      };
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({ platformWrites: () => true, imageGeneration: () => true, imageSaving: () => true,
          mediaUpload: () => true, computerInput: () => true, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          policy: {
            allowedPrivateUsers: ['wxid_owner'], ownerIds: ['wxid_owner'], allowedGroupChats: [],
            requireGroupMention: true, maxMessagesPerMinute: 10, privateShortWindowPerMin: 10, groupShortWindowPerMin: 7,
            sendDelayMs: 0, requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false, inboundBatchWindowMs: 10 },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG, quietHoursStart: '07:59', quietHoursEnd: '07:59' },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      await world.start({
        store,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        pushEvent: async (ev: Parameters<WorldHost['pushEvent']>[0], opts?: unknown) => {
          pushed.push({ event: ev as { type: string; dependencyOrigin?: string }, opts });
          return store.append({ ...ev, origin: ev.origin ?? 'external', blobs: undefined });
        },
      } as unknown as WorldHost);
      try {
        world.acceptInbound({
          chatId: 'wxid_owner', senderId: 'wxid_owner', senderName: '哥',
          isGroup: false, isMentionedMe: false, fromSelf: false,
          text: '在吗测试私聊', msgType: 1, msgId: 'owner-dm-1', timestamp: Date.now(),
        });
        await vi.waitFor(() => expect(pushed.some((p) => p.event.type === 'wechat.message')).toBe(true));
        const dmEvent = pushed.find((p) => p.event.type === 'wechat.message')!;
        expect(dmEvent.event.dependencyOrigin).toBe('user-input');
      } finally {
        await world.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes casual owner DM wechat_send through local style-rewriter while bypassing serious and technical replies', async () => {
    const http = await import('node:http');
    const dir = mkdtempSync(join(tmpdir(), 'wechat-owner-rewriter-'));
    let rewriterHits = 0;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        rewriterHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: '在呢\n刚忙完歇会吧' } }],
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const sentTexts: string[] = [];
    try {
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async () => ({ isError: true, text: 'none' })),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async (_chatId: string, text: string) => {
          sentTexts.push(text);
          return { isError: false, ambiguous: false, requestId: `r-${sentTexts.length}`, text: 'ok' };
        }),
        close: vi.fn(async () => undefined),
      };
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({ platformWrites: () => true, imageGeneration: () => true, imageSaving: () => true,
          mediaUpload: () => true, computerInput: () => true, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          localStyleModelUrl: `http://127.0.0.1:${addr.port}/v1`,
          localStyleModelName: 'wechat-rewriter-v3',
          styleRewriteMode: 'always' as const,
          policy: {
            allowedPrivateUsers: ['wxid_owner'], ownerIds: ['wxid_owner'], allowedGroupChats: [],
            requireGroupMention: true, maxMessagesPerMinute: 10, privateShortWindowPerMin: 10, groupShortWindowPerMin: 7,
            sendDelayMs: 0, requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false, inboundBatchWindowMs: 10 },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG, quietHoursStart: '07:59', quietHoursEnd: '07:59' },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      await world.start({
        store,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        pushEvent: async (ev: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...ev, origin: ev.origin ?? 'external', blobs: undefined }),
      } as unknown as WorldHost);
      const sendTool = world.tools().find((t) => t.name === 'wechat_send')!;
      const toolCtx = { role: 'main', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, sessionId: 'main', round: 1 } as unknown as ToolCallContext;
      try {
        // 1. Casual owner DM -> rewritten into 2 short bubbles
        world.acceptInbound({
          chatId: 'wxid_owner', senderId: 'wxid_owner', senderName: '哥',
          isGroup: false, isMentionedMe: false, fromSelf: false,
          text: '刚忙完好累啊', msgType: 1, msgId: 'dm-casual-1', timestamp: Date.now(),
        });
        await vi.waitFor(() => expect(store.range({ source: 'wechat' }).length).toBeGreaterThanOrEqual(1));
        await sendTool.handler({ chat_id: 'wxid_owner', text: '我在呢，辛苦你忙完这一阵啦，赶紧好好休息一下吧。' }, toolCtx);
        expect(rewriterHits).toBe(1);
        expect(sentTexts).toEqual(['在呢', '刚忙完歇会吧']);

        // 2. Technical reply containing file path -> bypassed cleanly (no local rewrite call)
        await sendTool.handler({ chat_id: 'wxid_owner', text: '报告放在 /Users/demo/report.md 里' }, toolCtx);
        expect(rewriterHits).toBe(1);
        expect(sentTexts.at(-1)).toBe('报告放在 /Users/demo/report.md 里');

        // 3. Serious inbound owner DM -> bypassed cleanly (no local rewrite call)
        world.acceptInbound({
          chatId: 'wxid_owner', senderId: 'wxid_owner', senderName: '哥',
          isGroup: false, isMentionedMe: false, fromSelf: false,
          text: '家里老人住院了，现在有点慌', msgType: 1, msgId: 'dm-serious-1', timestamp: Date.now() + 1000,
        });
        await vi.waitFor(() => expect(store.range({ source: 'wechat' }).length).toBeGreaterThanOrEqual(2));
        await sendTool.handler({ chat_id: 'wxid_owner', text: '先别慌，急事要紧，我随时在' }, toolCtx);
        expect(rewriterHits).toBe(1);
        expect(sentTexts.at(-1)).toBe('先别慌，急事要紧，我随时在');
      } finally {
        await world.stop();
      }
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WeChatStyleFeedbackStore hot-reloads style-feedback.json & style-rules.json and feeds Desktop + WeChat prompts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-style-feedback-'));
    try {
      const store = new WeChatStyleFeedbackStore(dir);
      expect(store.snapshot()).toBeNull();

      writeFileSync(join(dir, 'style-rules.json'), JSON.stringify({
        version: 1,
        metrics: { p50_bubble_chars: 6, trailing_period_pct: 0.25 },
        rewriter_rules: ['每条短句控制在 3–15 字'],
      }));
      writeFileSync(join(dir, 'style-feedback.json'), JSON.stringify({
        version: 1,
        bannedPhrases: ['缓劲儿', '盒子饭'],
        badCases: [
          {
            id: 'bc-1',
            bad: '我刚拍完屏幕在缓劲儿呢。盒子饭吃完记得别马上就躺。',
            good: '刚才缓了会儿\n盒饭吃完别立马躺',
            surface: 'desktop',
            trained: false,
          },
        ],
      }));

      const snap1 = store.snapshot();
      expect(snap1).not.toBeNull();
      expect(snap1!.bannedPhrases).toEqual(['缓劲儿', '盒子饭']);
      expect(snap1!.untrainedCount).toBe(1);
      expect(snap1!.medianChars).toBe(6);

      const desktopHint = buildDesktopPetStyleHint(undefined, null, snap1);
      expect(desktopHint).toContain('缓劲儿');
      expect(desktopHint).toContain('盒子饭');
      expect(desktopHint).toContain('刚才缓了会儿 / 盒饭吃完别立马躺');
      expect(desktopHint).toContain('仅 0.25% 带句尾“。”');

      const ownerHint = buildWeChatOwnerStyleHint(undefined, null, snap1);
      expect(ownerHint).toContain('缓劲儿');
      expect(ownerHint).toContain('✅ 推荐自然口语：刚才缓了会儿 / 盒饭吃完别立马躺');

      const socialPrompt = buildWeChatSocialSystemPrompt({ styleFeedback: snap1 });
      expect(socialPrompt).toContain('盒子饭');
      expect(socialPrompt).toContain('近期口语校准');

      // Stage-2 guard rejects newly added banned phrase from feedback store
      const guard = validateWeChatStyleRewrite('我先歇会', '我先缓劲儿呢', snap1!.bannedPhrases);
      expect(guard.accepted).toBe(false);
      expect(guard.reason).toBe('banned_phrase:缓劲儿');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Latency optimizations: owner DM casual/normal pacing stays brisk and clean short drafts bypass local rewriter', () => {
    const analyzer = new WeChatEventAnalyzer();
    const ownerCasual: WeChatInboundMessage = {
      chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false, isMentionedMe: false, fromSelf: false, text: '刚下班有点累',
    };
    const ownerCasualDecision = computePacingDecision(ownerCasual, analyzer.analyze(ownerCasual), 'owner', DEFAULT_WECHAT_PACING_CONFIG, () => 0.9);
    expect(ownerCasualDecision.urgency).toBe('casual');
    expect(ownerCasualDecision.delayMs).toBeLessThanOrEqual(5_000);

    const ownerNormal: WeChatInboundMessage = {
      chatId: 'wxid_owner', senderId: 'wxid_owner', isGroup: false, isMentionedMe: false, fromSelf: false, text: '我刚才把今天要整理的东西都归档好了',
    };
    const ownerNormalDecision = computePacingDecision(ownerNormal, analyzer.analyze(ownerNormal), 'owner', DEFAULT_WECHAT_PACING_CONFIG, () => 0.9);
    expect(ownerNormalDecision.urgency).toBe('normal');
    expect(ownerNormalDecision.delayMs).toBeLessThanOrEqual(3_500);

    // Clean short colloquial draft <= 14 chars bypasses local 18890 (~2.5s saved)
    expect(decideWeChatStyleRewriteRoute({ draftText: '行，你先忙吧', intentMode: 'chitchat' })).toEqual({
      action: 'bypass',
      reason: 'already_clean_short',
    });
    // Short draft with stiff punctuation or banned phrase STILL routes to local rewriter
    expect(decideWeChatStyleRewriteRoute({ draftText: '辛苦了，早点睡。', intentMode: 'chitchat' }).action).toBe('rewrite');
    expect(decideWeChatStyleRewriteRoute({ draftText: '刚在缓劲儿呢', intentMode: 'chitchat' }).action).toBe('rewrite');
  });

  it('Sticker vault supports colloquial Chinese synonym recall, INDEX.md curated import, and pre-learn md5/sha256 dedup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-sticker-upgrade-'));
    const vault = new WeChatStickerVault(join(dir, 'wechat', 'sticker-vault.sqlite'));
    try {
      const generalDuck = join(dir, 'workspace', 'stickers', 'general', 'duck');
      const generalPanda = join(dir, 'workspace', 'stickers', 'general', 'panda');
      mkdirSync(generalDuck, { recursive: true });
      mkdirSync(generalPanda, { recursive: true });
      const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
      writeFileSync(join(generalDuck, '04-开心到飞起.png'), Buffer.concat([pngMagic, Buffer.from('duck-happy')]));
      writeFileSync(join(generalPanda, '03-无语.png'), Buffer.concat([pngMagic, Buffer.from('panda-speechless')]));
      writeFileSync(join(generalPanda, '01-快乐.gif'), Buffer.from('GIF89a123456'));
      writeFileSync(join(dir, 'workspace', 'stickers', 'INDEX.md'), [
        '# 曦的表情包索引',
        '| 文件 | 画面 / 字 | 标签 | 什么时候用 | 别用 | 强度 |',
        '|---|---|---|---|---|---|',
        '| `stickers/general/duck/04-开心到飞起.png` | 白鸭起飞，字「开心到飞起」 | 开心、庆祝 | 好消息 | 对方难过时 | 2 |',
        '| `stickers/general/panda/03-无语.png` | 熊猫头沉默，字「无语」 | 无语、嫌弃 | 离谱、无奈 | 对方认真时 | 1 |',
        '| `stickers/general/panda/01-快乐.gif` | 熊猫头笑 | 开心 | 开心 | 难过时 | 2 |',
      ].join('\n'));

      const imported = vault.importIndexedStickers(dir);
      expect(imported).toEqual({ imported: 2, skipped: 1, rejected: 0 });
      expect(vault.count()).toBe(2);

      // Colloquial Chinese phrasing matches canonical tags even without exact tag word overlap
      const happyHits = vault.recallForIntent('哈哈笑死了太棒了', 'peer', { familiarity: 'close', random: () => 0 });
      expect(happyHits[0]?.ocr_text).toBe('开心到飞起');
      expect(happyHits[0]?.tone_level).toBe('playful');

      const speechlessHits = vault.recallForIntent('这也太离谱了吧服了', 'peer', { familiarity: 'stranger', random: () => 0 });
      expect(speechlessHits[0]?.ocr_text).toBe('无语');
      expect(speechlessHits[0]?.tone_level).toBe('mild');

      // Serious intent still blocks all stickers
      expect(vault.recallForIntent('离谱出车祸了', 'peer', { intentMode: 'serious', familiarity: 'close' })).toEqual([]);

      // Pre-learn deduplication recognizes already-indexed file by sha256
      expect(vault.hasSticker({ filePath: join(generalDuck, '04-开心到飞起.png'), scope: 'any@chatroom' })).toBe(true);
      expect(vault.hasSticker({ xmlMd5: 'deadbeef', scope: 'any@chatroom' })).toBe(false);
    } finally {
      vault.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizeWeChatPlainText unescapes literal \\n outside code blocks so escaped newlines never leak into WeChat', () => {
    expect(sanitizeWeChatPlainText('当面骂完还得跑\\n你又不追人')).toBe('当面骂完还得跑\n你又不追人');
    expect(splitOutboundBubbles(sanitizeWeChatPlainText('当面骂完还得跑\\n你又不追人'), 2)).toEqual([
      '当面骂完还得跑',
      '你又不追人',
    ]);
    // Preserves literal \n inside fenced code blocks
    expect(sanitizeWeChatPlainText('看代码\\n```js\nconsole.log("a\\nb");\n```')).toBe(
      '看代码\n```js\nconsole.log("a\\nb");\n```',
    );
  });

  it('wechat_whitelist lets owner main session verify and hot-persist @chatroom groups while blocking non-main roles and unverified IDs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-whitelist-tool-'));
    try {
      let allowedGroups = ['12345678901@chatroom'];
      const transport: WeChatTransport = {
        getStatus: async () => ({
          installed: true, cliPath: '/usr/local/bin/wechat-use', readMcpPath: '/usr/local/bin/wechat-mcp', sendMcpPath: '/usr/local/bin/wechat-send-mcp',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ok', queryReady: true, submissionReady: true, deliveryVerified: true, sendBackend: 'mcp',
        }),
        listSessions: async () => ({
          text: JSON.stringify({ rows: [{ username: '12345678902@chatroom', display_name: '测试群聊A' }] }),
          isError: false,
        }),
        listContacts: async () => ({ text: JSON.stringify({ rows: [] }), isError: false }),
        getHistory: async () => ({ text: '[]', isError: false }),
        searchMessages: async () => ({ text: '[]', isError: false }),
        getImage: async () => ({ text: '', isError: true }),
        transcribeAudio: async () => ({ ok: false, transcript: '', rawText: '' }),
        synthesizeVoice: async () => ({ ok: false }),
        sendMessage: async () => ({ text: 'ok', isError: false, ambiguous: false }),
        close: async () => {},
      };
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({
          platformWrites: () => true,
          imageGeneration: () => false,
          imageSaving: () => false,
          mediaUpload: () => false,
          computerInput: () => false,
          desktopTargetAllowed: () => false,
        }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        persistAllowedGroups: (csv) => {
          allowedGroups = csv.split(',').map((s) => s.trim()).filter(Boolean);
        },
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          policy: {
            allowedPrivateUsers: ['wxid_owner'], ownerIds: ['wxid_owner'], allowedGroupChats: [...allowedGroups],
            requireGroupMention: true, maxMessagesPerMinute: 10, privateShortWindowPerMin: 10, groupShortWindowPerMin: 7,
            sendDelayMs: 0, requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      const wlTool = world.tools().find((t) => t.name === 'wechat_whitelist')!;
      const mainCtx = { role: 'main', sessionId: 'main', round: 1, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as ToolCallContext;
      const socialCtx = { role: 'wechat-social', sessionId: 'wechat-social', round: 1, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as ToolCallContext;
      const asOutcome = (res: unknown) => res as { text: string; failed?: boolean };

      // 1. Non-main isolated role is hard-blocked
      const denied = asOutcome(await wlTool.handler({ action: 'add_group', chat_id: '12345678902@chatroom' }, socialCtx));
      expect(denied.failed).toBe(true);

      // 2. Rejects private wxid / invalid format and unverified nonexistent @chatroom
      expect(asOutcome(await wlTool.handler({ action: 'add_group', chat_id: 'wxid_stranger' }, mainCtx)).failed).toBe(true);
      expect(asOutcome(await wlTool.handler({ action: 'add_group', chat_id: '999999@chatroom' }, mainCtx)).failed).toBe(true);

      // 3. Verified joined group hot-persists immediately
      const added = asOutcome(await wlTool.handler({ action: 'add_group', chat_id: '12345678902@chatroom', group_name: '测试群聊A' }, mainCtx));
      expect(added.failed).not.toBe(true);
      expect(allowedGroups).toEqual(['12345678901@chatroom', '12345678902@chatroom']);

      // 4. List & remove_group work cleanly
      const listed = JSON.parse(asOutcome(await wlTool.handler({ action: 'list' }, mainCtx)).text);
      expect(listed.allowedGroupChats).toEqual(['12345678901@chatroom', '12345678902@chatroom']);
      const removed = asOutcome(await wlTool.handler({ action: 'remove_group', chat_id: '12345678902@chatroom' }, mainCtx));
      expect(removed.failed).not.toBe(true);
      expect(allowedGroups).toEqual(['12345678901@chatroom']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces origin channel affinity in selectToolsForContext (WeChat hides pet_say/pet_ask; Desktop clears leftover WeChat stickiness)', () => {
    const makeSchema = (name: string): RoutableToolSchema => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      tags: ['act'],
    });
    const allSchemas: RoutableToolSchema[] = [
      makeSchema('pet_say'),
      makeSchema('pet_ask'),
      makeSchema('end_turn'),
      makeSchema('memory_remember'),
      makeSchema('wechat_send'),
      makeSchema('wechat_history'),
    ];
    const eventFrame = (output: string): ContextRecord => ({
      item: { type: 'function_call_output', call_id: 'evf_1', output },
      context: { frame: { events: [{ cursor: 1 }] } },
    } as unknown as ContextRecord);
    const toolCall = (name: string): ContextRecord => ({
      item: { type: 'function_call', call_id: 'call_1', name, arguments: '{}' },
      context: {},
    } as unknown as ContextRecord);

    // 1. WeChat inbound turn: hides pet_say/pet_ask, keeps wechat_send & general tools
    const wechatTurn = [
      eventFrame('[1 new event]\n[微信私聊 wxid_owner] 哥 (wxid_owner): 你发哪去了'),
    ];
    expect(detectLatestInboundChannel(wechatTurn)?.channel).toBe('wechat');
    const wechatSelected = selectToolsForContext(wechatTurn, allSchemas).map((t) => t.name);
    expect(wechatSelected).toContain('wechat_send');
    expect(wechatSelected).toContain('end_turn');
    expect(wechatSelected).not.toContain('pet_say');
    expect(wechatSelected).not.toContain('pet_ask');

    // 2. WeChat inbound explicitly asking to speak on desktop unlocks pet_say
    const wechatAskDesktop = [
      eventFrame('[1 new event]\n[微信私聊 wxid_owner] 哥 (wxid_owner): 你去桌面上冒泡提醒我喝水'),
    ];
    const unlockedSelected = selectToolsForContext(wechatAskDesktop, allSchemas).map((t) => t.name);
    expect(unlockedSelected).toContain('pet_say');
    expect(unlockedSelected).toContain('wechat_send');

    // 3. Switching back to Desktop casual chat drops stale WeChat stickiness from previous turn
    const backToDesktop = [
      eventFrame('[1 new event]\n[微信私聊 wxid_owner] 哥 (wxid_owner): 在吗'),
      toolCall('wechat_send'),
      eventFrame('[1 new event]\n[11-26 周四 00:10] [typed] 烨:今天吃啥'),
    ];
    expect(detectLatestInboundChannel(backToDesktop)?.channel).toBe('desktop');
    const desktopSelected = selectToolsForContext(backToDesktop, allSchemas).map((t) => t.name);
    expect(desktopSelected).toContain('pet_say');
    expect(desktopSelected).not.toContain('wechat_send');

    // 4. Desktop turn explicitly mentioning WeChat activates wechat_send alongside pet_say
    const desktopAskWeChat = [
      eventFrame('[1 new event]\n[11-26 周四 00:11] [typed] 烨:帮我去群聊里发个自我介绍'),
    ];
    const desktopWeChatSelected = selectToolsForContext(desktopAskWeChat, allSchemas).map((t) => t.name);
    expect(desktopWeChatSelected).toContain('pet_say');
    expect(desktopWeChatSelected).toContain('wechat_send');

    // 5. WeChat turn does not leak stale CUA screenshot tools from an earlier Desktop turn
    const schemasWithCua = [...allSchemas, makeSchema('pet_cua_wait'), makeSchema('pet_cua_look')];
    const wechatAfterDesktopCua = [
      eventFrame('[1 new event]\n[11-26 周四 00:05] [typed] 烨:帮我看看桌面屏幕'),
      eventFrame('[1 new event]\n[微信私聊 wxid_owner] 哥 (wxid_owner): 你在干吗？'),
    ];
    const wechatNoCua = selectToolsForContext(wechatAfterDesktopCua, schemasWithCua).map((t) => t.name);
    expect(wechatNoCua).toContain('wechat_send');
    expect(wechatNoCua).not.toContain('pet_cua_wait');
    expect(wechatNoCua).not.toContain('pet_cua_look');
  });

  it('W14: disables cold-group guard and private/group/turn/global rate limits via reversible config switches while preserving security guardrails', async () => {
    const parsedCfg = readWeChatConfig({
      allowedPrivateUsers: 'wxid_owner',
      ownerIds: 'wxid_owner',
      allowedGroupChats: '12345678902@chatroom',
      coldGroupGuardEnabled: false,
      rateLimitsEnabled: false,
      privateShortWindowPerMin: 0,
      groupShortWindowPerMin: 0,
      maxBubblesPerTurn: 0,
      longWindow5MinMax: 0,
      longWindow1HourMax: 0,
      quietHoursStart: '00:00',
      quietHoursEnd: '00:00',
    });
    expect(parsedCfg.policy.rateLimitsEnabled).toBe(false);
    expect(parsedCfg.policy.privateShortWindowPerMin).toBe(0);
    expect(parsedCfg.policy.groupShortWindowPerMin).toBe(0);
    expect(parsedCfg.policy.maxBubblesPerTurn).toBe(0);
    expect(parsedCfg.policy.longWindow5MinMax).toBe(0);
    expect(parsedCfg.policy.longWindow1HourMax).toBe(0);
    expect(parsedCfg.proactive.coldGroupGuardEnabled).toBe(false);

    // Layer 1/2/3 & circuit breaker are bypassed when rateLimitsEnabled=false
    const policy = new WeChatPolicyEngine(() => ({
      ...parsedCfg.policy,
      sendDelayMs: 0,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
    }));
    for (let i = 0; i < 8; i += 1) {
      expect(() => policy.consumeTurnBubble('turn-1', i % 2 === 0)).not.toThrow();
    }
    policy.recordSendOutcome(false);
    policy.recordSendOutcome(false);
    expect(policy.isCircuitBreakerActive()).toBe(true);
    for (let i = 0; i < 15; i += 1) {
      await policy.enqueueOutbound(async () => i, 0, { chatId: 'wxid_owner' });
      await policy.enqueueOutbound(async () => i, 0, { chatId: '12345678902@chatroom' });
    }
    expect(policy.checkRateLayers('wxid_owner').allowed).toBe(true);
    expect(policy.checkRateLayers('12345678902@chatroom').allowed).toBe(true);
    expect(policy.rateLimitSnapshot().rateLimitsEnabled).toBe(false);

    // Whitelist, emergency mute, and external local-write isolation remain strictly enforced
    expect(policy.checkOutbound('wxid_not_whitelisted').allowed).toBe(false);
    expect(policy.checkOutbound('999999@chatroom').allowed).toBe(false);
    expect(policy.canTriggerLocalWrite({ chatId: '12345678902@chatroom', senderId: 'wxid_owner', isGroup: true })).toBe(false);
    policy.muteChat('wxid_owner', 10);
    expect(policy.checkOutbound('wxid_owner').allowed).toBe(false);
    policy.unmuteChat('wxid_owner');

    // Proactive engine allows cold/empty whitelisted groups when coldGroupGuardEnabled=false, while keeping serious-topic restraint
    const now = new Date('2026-11-26T14:00:00+08:00');
    const proactiveOff = new WeChatProactiveEngine(() => ({
      ...DEFAULT_WECHAT_PROACTIVE_CONFIG,
      enabled: true,
      coldGroupGuardEnabled: false,
      quietHoursStart: '00:00',
      quietHoursEnd: '00:00',
    }));
    expect(proactiveOff.evaluateGroupIcebreaker('12345678902@chatroom', [], now).allowed).toBe(true);
    expect(proactiveOff.evaluateSseGroupActivity(
      '12345678902@chatroom',
      [{ senderId: 'wxid_a', text: '哈喽', timestamp: now.getTime() - 25 * 60_000 }],
      now,
      () => 0,
    ).allowed).toBe(true);
    expect(proactiveOff.evaluateGroupIcebreaker(
      '12345678902@chatroom',
      [{ senderId: 'wxid_a', text: '家里有人住院了很担心', timestamp: now.getTime() - 1000 }],
      now,
    ).allowed).toBe(false);
    expect(proactiveOff.snapshot(now).coldGroupGuardEnabled).toBe(false);

    // wechat_status & wechat_proactive_check(target="group") report both flags accurately
    const dir = mkdtempSync(join(tmpdir(), 'wechat-w14-switches-'));
    try {
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async () => ({ isError: true, text: 'none' })),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async () => ({ isError: false, ambiguous: false, requestId: 'r1', text: 'ok' })),
        close: vi.fn(async () => undefined),
      };
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({
          platformWrites: () => true, imageGeneration: () => false, imageSaving: () => false,
          mediaUpload: () => false, computerInput: () => false, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true,
        }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        readConfig: () => ({
          ...parsedCfg,
          inboundEnabled: false,
          autoTranscribeInboundVoice: false,
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false },
          policy: { ...parsedCfg.policy, sendDelayMs: 0, bubbleGapMinMs: 0, bubbleGapMaxMs: 0, requireSendApproval: false },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      const ctx = { role: 'main', sessionId: 'main', round: 1, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as ToolCallContext;
      const statusTool = world.tools().find((t) => t.name === 'wechat_status')!;
      const statusJson = JSON.parse((await statusTool.handler({}, ctx) as { text: string }).text);
      expect(statusJson.rateLimitsEnabled).toBe(false);
      expect(statusJson.coldGroupGuardEnabled).toBe(false);
      expect(statusJson.policy.rateLimitsEnabled).toBe(false);
      expect(statusJson.proactive.coldGroupGuardEnabled).toBe(false);

      const proactiveTool = world.tools().find((t) => t.name === 'wechat_proactive_check')!;
      const groupCheck = JSON.parse((await proactiveTool.handler({ target: 'group', chat_id: '12345678902@chatroom' }, ctx) as { text: string }).text);
      expect(groupCheck.coldGroupGuardEnabled).toBe(false);
      expect(groupCheck.allowed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Phase 8-2: enforces per-chat atomic turn lock, unmentioned group Reply Gate + [NO_REPLY], silent-group daytime chatter, text-first sticker pairing, playful unlock, and dead-file pruning', async () => {
    // 1. Per-chat atomic turn lock prevents A1 -> B1 -> A2 -> B2 interleaving
    const policy = makePolicy({ sendDelayMs: 0, bubbleGapMinMs: 0, bubbleGapMaxMs: 0, rateLimitsEnabled: false });
    const order: string[] = [];
    await Promise.all([
      policy.withChatTurnLock('12345678902@chatroom', async () => {
        order.push('A1');
        await new Promise((r) => setTimeout(r, 25));
        order.push('A2');
      }),
      policy.withChatTurnLock('12345678902@chatroom', async () => {
        order.push('B1');
        order.push('B2');
      }),
    ]);
    expect(order).toEqual(['A1', 'A2', 'B1', 'B2']);

    // 2. [NO_REPLY] sentinel tokens are cleanly detected as silent directions
    expect(isWeChatSilentStageDirection('[NO_REPLY]')).toBe(true);
    expect(isWeChatSilentStageDirection('NO_REPLY')).toBe(true);
    expect(isWeChatSilentStageDirection('这评论笑死')).toBe(false);

    // 3. Natural unmentioned group Reply Gate & silent-group daytime chatter
    const proactive = new WeChatProactiveEngine(() => ({
      ...DEFAULT_WECHAT_PROACTIVE_CONFIG,
      enabled: true,
      groupNaturalReplyEnabled: true,
      groupNaturalReplyCooldownSec: 30,
      silentGroupChatterEnabled: true,
      silentGroupIdleMinutes: 180,
      silentGroupDayStartHour: 10,
      silentGroupDayEndHour: 22,
      silentGroupMaxPerDay: 2,
      quietHoursStart: '00:00',
      quietHoursEnd: '00:00',
    }));
    const t0 = new Date('2026-11-26T14:00:00+08:00');
    expect(proactive.evaluateNaturalGroupReply('12345678902@chatroom', '哈哈哈这短剧太离谱了', t0).allowed).toBe(true);
    expect(proactive.evaluateNaturalGroupReply('12345678902@chatroom', '家里有人住院了', t0).allowed).toBe(false);
    proactive.recordGroupNaturalReply('12345678902@chatroom', t0);
    // Within 30s anti-interrupt window -> blocked; after 31s -> allowed again without 45-min / 3-per-day cap
    expect(proactive.evaluateNaturalGroupReply('12345678902@chatroom', '下一条消息', new Date(t0.getTime() + 10_000)).allowed).toBe(false);
    expect(proactive.evaluateNaturalGroupReply('12345678902@chatroom', '下一条消息', new Date(t0.getTime() + 35_000)).allowed).toBe(true);
    // 2 consecutive unanswered natural replies pause until inbound arrives
    proactive.recordGroupNaturalReply('12345678902@chatroom', new Date(t0.getTime() + 36_000));
    expect(proactive.evaluateNaturalGroupReply('12345678902@chatroom', '没人理后', new Date(t0.getTime() + 90_000)).allowed).toBe(false);
    proactive.recordInbound('12345678902@chatroom');
    expect(proactive.evaluateNaturalGroupReply('12345678902@chatroom', '大家又聊起来了', new Date(t0.getTime() + 95_000)).allowed).toBe(true);

    // Silent-group daytime chatter: blocked at 03:00 or when silent < 180 min; allowed at 14:00 after 200 min silence
    const night = new Date('2026-11-26T03:00:00+08:00');
    expect(proactive.evaluateSilentGroupChatter('12345678902@chatroom', night.getTime() - 240 * 60_000, night).allowed).toBe(false);
    expect(proactive.evaluateSilentGroupChatter('12345678902@chatroom', t0.getTime() - 60 * 60_000, t0).allowed).toBe(false);
    expect(proactive.evaluateSilentGroupChatter('12345678902@chatroom', t0.getTime() - 200 * 60_000, t0).allowed).toBe(true);

    // 4. StickerVault unlocks playful for strangers, prunes missing files, and pairs wechat_send(text + sticker_intent) atomically
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase82-'));
    try {
      const wsDir = join(dir, 'workspace');
      const stickersDir = join(wsDir, 'stickers', 'global');
      mkdirSync(stickersDir, { recursive: true });
      const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
      const laughPath = join(stickersDir, 'laugh.png');
      const gonePath = join(stickersDir, 'gone.png');
      writeFileSync(laughPath, pngBytes);
      writeFileSync(gonePath, Buffer.concat([pngBytes, Buffer.from('2')]));

      const socialDir = join(dir, 'wechat');
      const vault = new WeChatStickerVault(join(socialDir, 'sticker-vault.sqlite'));
      vault.upsertSticker({
        filePath: laughPath,
        format: 'png',
        ocrText: '笑死',
        emotionTags: ['开心', '大笑'],
        usageRule: '笑死、太搞笑时配图',
        scope: 'global',
        toneLevel: 'playful',
        pinned: true,
      });
      vault.upsertSticker({
        filePath: gonePath,
        format: 'png',
        ocrText: '临时',
        emotionTags: ['临时'],
        scope: 'global',
        toneLevel: 'mild',
      });
      // playful is now available even for stranger familiarity
      const strangerHits = vault.recallForIntent('笑死太好笑了', '12345678902@chatroom', { familiarity: 'stranger', random: () => 0 });
      expect(strangerHits.length).toBe(1);
      expect(strangerHits[0]?.tone_level).toBe('playful');
      // pruneMissingFiles removes deleted file records cleanly
      rmSync(gonePath);
      expect(vault.pruneMissingFiles()).toBe(1);
      expect(vault.count()).toBe(1);
      vault.close();

      // wechat_send(text + sticker_intent) sends text bubbles first then paired sticker in one atomic turn
      const sentPayloads: Array<{ text: string; imagePath?: string }> = [];
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async () => ({ isError: true, text: 'none' })),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async (_chatId: string, text: string, opts?: { imagePath?: string }) => {
          sentPayloads.push({ text, imagePath: opts?.imagePath });
          return { isError: false, ambiguous: false, requestId: `r-${sentPayloads.length}`, text: 'ok' };
        }),
        close: vi.fn(async () => undefined),
      };
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({
          platformWrites: () => true, imageGeneration: () => false, imageSaving: () => false,
          mediaUpload: () => false, computerInput: () => false, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true,
        }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        outboundRoots: () => [wsDir],
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false, autoStickerPairingEnabled: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          policy: {
            allowedPrivateUsers: ['wxid_owner'], ownerIds: ['wxid_owner'], allowedGroupChats: ['12345678902@chatroom'],
            requireGroupMention: true, rateLimitsEnabled: false, maxMessagesPerMinute: 10, sendDelayMs: 0,
            bubbleGapMinMs: 0, bubbleGapMaxMs: 0, requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG, coldGroupGuardEnabled: false, groupNaturalReplyEnabled: true, quietHoursStart: '00:00', quietHoursEnd: '00:00' },
        }),
        transport,
        socialDataDir: socialDir,
      });
      const sendTool = world.tools().find((t) => t.name === 'wechat_send')!;
      const ctx = { role: 'main', sessionId: 'main', round: 1, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as ToolCallContext;
      const res = await sendTool.handler({ chat_id: 'wxid_owner', text: '这评论笑死我了', sticker_intent: '笑死' }, ctx) as { text: string; failed?: boolean };
      expect(res.failed).not.toBe(true);
      expect(res.text).toContain('paired_sticker=1');
      expect(sentPayloads.length).toBe(2);
      expect(sentPayloads[0]!.text).toBe('这评论笑死我了');
      expect(sentPayloads[1]!.imagePath).toBe(realpathSync(laughPath));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Phase 8-3: parses WeChat refer/<refermsg> quote-replies, wakes Xi directly in groups, preserves quote metadata in batch merges, and exposes quoted context in history', async () => {
    const quoteXml = '<msg><appmsg appid="" sdkver="0"><title>[旺柴][旺柴]</title><type>57</type><refermsg><type>1</type><svrid>3142941655461350808</svrid><fromusr>12345678902@chatroom</fromusr><chatusr>wxid_auqjw5uywjud19</chatusr><displayname>曦</displayname><content>一整天全刷短剧了</content></refermsg></appmsg></msg>';

    // 1. Live bridge payload with nested `refer` object
    const parsedWithRefer = parseBridgeSsePayload(JSON.stringify({
      chat_id: '12345678902@chatroom',
      sender_wxid: 'wxid_wve8ttt5p7q222',
      sender_display_name: '吴倩媚',
      is_group: true,
      is_mentioned: false,
      local_type: 244813135921,
      display_text: '[旺柴][旺柴]',
      display_text_rendered: '[引用 曦 「一整天全刷短剧了」] ↳ 吴倩媚: [旺柴][旺柴]',
      refer: {
        chat_user: 'wxid_auqjw5uywjud19',
        content: '一整天全刷短剧了',
        display_name: '曦',
        from_user: '12345678902@chatroom',
        svr_id: '3142941655461350808',
      },
      message_content: quoteXml,
      server_id: '3663868374870656064',
    }));
    expect(parsedWithRefer).not.toBeNull();
    expect(parsedWithRefer?.text).toBe('[旺柴][旺柴]');
    expect(parsedWithRefer?.quotedText).toBe('一整天全刷短剧了');
    expect(parsedWithRefer?.quotedSender).toBe('曦');
    expect(parsedWithRefer?.quotedSenderId).toBe('wxid_auqjw5uywjud19');

    // 2. XML-only fallback (no display_text and no refer object) extracts clean title & <refermsg>
    const parsedXmlOnly = parseBridgeSsePayload(JSON.stringify({
      chat_id: '12345678902@chatroom',
      sender_wxid: 'wxid_wve8ttt5p7q222',
      sender_display_name: '吴倩媚',
      is_group: true,
      is_mentioned: false,
      message_content: quoteXml,
    }));
    expect(parsedXmlOnly?.text).toBe('[旺柴][旺柴]');
    expect(parsedXmlOnly?.quotedText).toBe('一整天全刷短剧了');
    expect(parsedXmlOnly?.quotedSender).toBe('曦');
    expect(parsedXmlOnly?.quotedSenderId).toBe('wxid_auqjw5uywjud19');

    // 3. Quoting an image normalizes quoted content to [图片] and never leaks raw XML or misclassifies as file
    const parsedQuotedImg = parseBridgeSsePayload(JSON.stringify({
      chat_id: '12345678902@chatroom',
      sender_wxid: 'wxid_wve8ttt5p7q222',
      is_group: true,
      display_text: '这张太好笑了',
      message_content: '<msg><appmsg><title>这张太好笑了</title><type>57</type><refermsg><type>3</type><fromusr>12345678902@chatroom</fromusr><chatusr>wxid_auqjw5uywjud19</chatusr><displayname>曦</displayname><content>&lt;msg&gt;&lt;img /&gt;&lt;/msg&gt;</content></refermsg></appmsg></msg>',
    }));
    expect(parsedQuotedImg?.quotedText).toBe('[图片]');
    expect(parsedQuotedImg?.quotedSenderId).toBe('wxid_auqjw5uywjud19');
    expect(detectMediaKindFromText(quoteXml)).toBeNull();

    // 4. Policy direct wakeup: matches Xi by wxid OR display name; ignores quotes targeting other members
    const policy = makePolicy({ allowedGroupChats: ['12345678902@chatroom'], requireGroupMention: true });
    policy.setSelfAccount('wxid_auqjw5uywjud19');
    expect(policy.isDirectWakeup(parsedWithRefer!)).toBe(true);
    expect(policy.shouldProcessInbound(parsedWithRefer!)).toBe(true);
    // Even if Xi's group nickname is customized, matching quotedSenderId === selfId still wakes her
    expect(policy.shouldProcessInbound({ ...parsedWithRefer!, quotedSender: '妹妹' })).toBe(true);
    // Quoting another participant does NOT count as direct wakeup
    expect(policy.shouldProcessInbound({
      ...parsedWithRefer!,
      quotedSender: '张三',
      quotedSenderId: 'wxid_other_member',
    })).toBe(false);

    // 5. InboundMessageBatcher preserves quote metadata when a second short message follows in the same burst
    let mergedMsg: WeChatInboundMessage | null = null;
    const batcher = new InboundMessageBatcher(() => 20, (merged) => { mergedMsg = merged; });
    batcher.enqueue(parsedWithRefer!);
    batcher.enqueue({
      chatId: '12345678902@chatroom',
      groupId: '12345678902@chatroom',
      senderId: 'wxid_wve8ttt5p7q222',
      senderName: '吴倩媚',
      isGroup: true,
      isMentionedMe: false,
      fromSelf: false,
      text: '你也太能刷了',
      timestamp: Date.now() + 5,
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(mergedMsg).not.toBeNull();
    expect(mergedMsg!.quotedText).toBe('一整天全刷短剧了');
    expect(mergedMsg!.quotedSenderId).toBe('wxid_auqjw5uywjud19');
    expect(policy.shouldProcessInbound(mergedMsg!)).toBe(true);

    // 6. End-to-end WeChatWorld: group quote-reply to Xi wakes Engaged(quote), runs activeDialogue=true, and puts quoted context in history
    const dir = mkdtempSync(join(tmpdir(), 'wechat-quote-e2e-'));
    try {
      const sentTexts: string[] = [];
      let capturedBrief: Record<string, unknown> | null = null;
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_auqjw5uywjud19', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async () => ({ isError: true, text: 'none' })),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async (_chatId: string, text: string) => {
          sentTexts.push(text);
          return { isError: false, ambiguous: false, requestId: `q-${sentTexts.length}`, text: 'ok' };
        }),
        close: vi.fn(async () => undefined),
      };
      const storeEvents: Array<{ cursor: number; type: string; source: string; ts: string; text: string; senderKey?: string; meta?: Record<string, unknown> }> = [];
      const host = {
        store: {
          range: vi.fn(({ senderKey }: { senderKey?: string }) =>
            storeEvents.filter((e) => !senderKey || e.senderKey === senderKey),
          ),
        },
        pushEvent: vi.fn(async (ev: { type: string; source: string; ts: string; text: string; senderKey?: string; meta?: Record<string, unknown> }) => {
          storeEvents.push({ ...ev, cursor: storeEvents.length + 1 });
        }),
        cognition: {
          request: vi.fn(async ({ brief }: { brief: string }) => {
            capturedBrief = JSON.parse(brief) as Record<string, unknown>;
            return { text: '哈哈哈我也是刷上头了' };
          }),
        },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      };
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({
          platformWrites: () => false, imageGeneration: () => false, imageSaving: () => false,
          mediaUpload: () => false, computerInput: () => false, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true,
        }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false, autoStickerPairingEnabled: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          policy: {
            allowedPrivateUsers: ['filehelper'], ownerIds: ['filehelper'], allowedGroupChats: ['12345678902@chatroom'],
            requireGroupMention: true, rateLimitsEnabled: false, maxMessagesPerMinute: 10, sendDelayMs: 0,
            bubbleGapMinMs: 0, bubbleGapMaxMs: 0, requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false, inboundBatchWindowMs: 0 },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG, coldGroupGuardEnabled: false, groupNaturalReplyEnabled: true, quietHoursStart: '00:00', quietHoursEnd: '00:00' },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      await world.start(host as never);
      await new Promise((r) => setTimeout(r, 20));
      world.acceptInbound(parsedWithRefer!);
      await new Promise((r) => setTimeout(r, 80));

      expect(sentTexts).toEqual(['哈哈哈我也是刷上头了']);
      expect(capturedBrief).not.toBeNull();
      expect(capturedBrief!.activeDialogue).toBe(true);
      expect(capturedBrief!.replyGate).toBeUndefined();
      const history = capturedBrief!.history as Array<{ role: string; sender?: string; text: string }>;
      expect(history.some((h) => h.text.includes('[引用 曦：「一整天全刷短剧了」]') && h.text.includes('[旺柴][旺柴]'))).toBe(true);
      await world.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Phase 8-4: handles colloquial emergency mute, owner unmentioned group mute, and resume without future-tense conflict', () => {
    const policy = makePolicy();
    const now = 1_795_673_000_000;

    // Colloquial mute phrases & future-tense defer should be recognized as mute, NOT resume
    for (const phrase of ['你先别说话了 我在这给你修系统呢', '等下再说话', '等会改好了我叫你@曦', '先别吭声']) {
      expect(isEmergencyMuteCommand(phrase), phrase).toBe(true);
      expect(isResumeCommand(phrase), phrase).toBe(false);
    }
    expect(isResumeCommand('改好了')).toBe(true);
    expect(isResumeCommand('可以说话了')).toBe(true);

    // Owner can mute a group directly without explicit @曦
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_owner', isGroup: true, isMentionedMe: false, fromSelf: false,
      text: '你先别说话了 我在这给你修系统呢',
    }, now)).toBe(false);
    expect(policy.isChatMuted('12345@chatroom', now + 1_000)).toBe(true);

    // Owner can resume in group with colloquial phrase
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_owner', isGroup: true, isMentionedMe: false, fromSelf: false,
      text: '改好了',
    }, now + 5_000)).toBe(true);
    expect(policy.isChatMuted('12345@chatroom', now + 6_000)).toBe(false);

    // Quote-reply to Xi by any group member can also trigger emergency mute
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, isQuotedMe: true, fromSelf: false,
      text: '等下再说话',
    }, now + 10_000)).toBe(false);
    expect(policy.isChatMuted('12345@chatroom', now + 11_000)).toBe(true);

    // Group member naming Xi can resume, while unrelated bare "改好了" stays muted
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false,
      text: '改好了',
    }, now + 12_000)).toBe(false);
    expect(policy.isChatMuted('12345@chatroom', now + 12_500)).toBe(true);
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false,
      text: '小曦可以说话了',
    }, now + 13_000)).toBe(true);
    expect(policy.isChatMuted('12345@chatroom', now + 13_500)).toBe(false);

    // Group member telling another member to shut up (`@老王 闭嘴` or quoting another member) must NOT mute Xi
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false,
      text: '@老王 闭嘴',
    }, now + 14_000)).toBe(false);
    expect(policy.isChatMuted('12345@chatroom', now + 14_500)).toBe(false);
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false,
      quotedSender: '老王', quotedText: '哈哈', text: '闭嘴',
    }, now + 15_000)).toBe(false);
    expect(policy.isChatMuted('12345@chatroom', now + 15_500)).toBe(false);

    // Regular group member telling Xi to shut up directly (without @曦) immediately mutes the group
    expect(policy.shouldProcessInbound({
      chatId: '12345@chatroom', senderId: 'wxid_friend', isGroup: true, isMentionedMe: false, fromSelf: false,
      text: '闭嘴',
    }, now + 16_000)).toBe(false);
    expect(policy.isChatMuted('12345@chatroom', now + 16_500)).toBe(true);
  });

  it('refuses a sticker archive destination symlink that escapes the sticker root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-archive-fence-'));
    const store = new WeChatStickerVault(join(dir, 'vault.sqlite'));
    try {
      const home = join(dir, 'home');
      const root = join(home, 'workspace', 'stickers');
      mkdirSync(join(root, 'legacy'), { recursive: true });
      mkdirSync(join(dir, 'outside'));
      writeFileSync(join(root, 'legacy', 'keep.txt'), 'original');
      symlinkSync(join(dir, 'outside'), join(root, '_archived'));
      expect(() => store.archiveFolder(home, 'legacy')).toThrow(/escapes/);
      expect(readFileSync(join(root, 'legacy', 'keep.txt'), 'utf8')).toBe('original');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('Phase 8-4: strips watermark-only OCR, prevents XML `?` question misclass, and enforces banned phrases & space-joined bubble tails', async () => {
    // Watermark-only OCR filtered cleanly while keeping real caption text
    expect(stripWatermarkOnlyOcr('— | 小抖音号：94922493649')).toBe('');
    expect(stripWatermarkOnlyOcr('J 抖音号：94922493649')).toBe('');
    expect(stripWatermarkOnlyOcr('猛虎初醒 | 抖音号：94922493649')).toBe('猛虎初醒');

    // Raw WeChat image XML (`<?xml version="1.0"?>`) must classify as share, NOT question
    expect(classifyWeChatIntent('<?xml version="1.0"?><msg><img aeskey="abc"/></msg>', true)).toBe('share');

    // Banned phrase (`有点东西`) must be rejected even if Stage-1 draft already contained it
    expect(validateWeChatStyleRewrite('确实有点东西', '确实有点东西').accepted).toBe(false);
    expect(sanitizeBannedWeChatPhrases('自己做饭还这么得意\n确实有点东西')).toBe('自己做饭还这么得意\n确实挺厉害');

    // Excess short segments beyond maxBubblesPerTurn=3 merge with space instead of awkward hard newline
    const bubbles = splitOutboundBubbles('吃完就困了\n正常\n那就去躺会儿\n别硬撑', 3);
    expect(bubbles).toEqual(['吃完就困了', '正常', '那就去躺会儿 别硬撑']);

    // Group prompt encodes public self-awareness while forbidding calling the owner 哥 or 主人
    const groupPrompt = buildWeChatSocialSystemPrompt();
    expect(groupPrompt).toContain('严禁喊“哥”或“主人”');
    expect(groupPrompt).toContain('[我发了表情包:');
  });

  it('Phase 8-4: separates when/avoid rules, purges poisoned stickers, blocks semantic conflicts, and keeps zero cooldown for newly learned stickers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase84-vault-'));
    try {
      const vault = new WeChatStickerVault(join(dir, 'sticker-vault.sqlite'));
      const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
      const p1 = join(dir, 'happy.png');
      const p2 = join(dir, 'full.png');
      const p3 = join(dir, 'poisoned.png');
      const p4 = join(dir, 'fresh.png');
      writeFileSync(p1, Buffer.concat([pngMagic, Buffer.from('happy-1')]));
      writeFileSync(p2, Buffer.concat([pngMagic, Buffer.from('full-2')]));
      writeFileSync(p3, Buffer.concat([pngMagic, Buffer.from('poisoned-3')]));
      writeFileSync(p4, Buffer.concat([pngMagic, Buffer.alloc(300, 0x42), Buffer.from('fresh-4')]));

      vault.upsertSticker({
        filePath: p1, format: 'png', scope: 'global', ocrText: '开心到飞起',
        emotionTags: ['开心', '庆祝'], usageRule: '适用：好消息；别用：对方难过时',
      });
      vault.upsertSticker({
        filePath: p2, format: 'png', scope: 'global', ocrText: '吃太撑了鸭',
        emotionTags: ['吃', '撑', '满足'], usageRule: '适用：吃撑、饭后', avoidWhen: '正事当前',
      });
      vault.upsertSticker({
        filePath: p3, format: 'png', scope: '12345@chatroom',
        emotionTags: ['未知'], visualVibe: '图片像素没拿到，判断不了画面内容',
        usageRule: '当前无法看到表情包画面，先不用于回复',
      });
      vault.upsertSticker({
        filePath: p4, format: 'png', scope: '12345@chatroom', ocrText: '装无辜',
        emotionTags: ['无奈', '装无辜'], visualVibe: '小猫气鼓鼓撇嘴', usageRule: '被吐槽时卖萌装无辜',
      });

      // Split when/avoid works and hitting `别用：对方难过时` must NOT boost happy sticker
      expect(splitUsageAndAvoid('适用：好消息；别用：对方难过时')).toEqual({ whenToUse: '好消息', avoidWhen: '对方难过时' });
      const sadRecall = vault.recallForIntent('今天好难过', '12345@chatroom', { familiarity: 'close' });
      expect(sadRecall.some((c) => c.ocr_text === '开心到飞起')).toBe(false);

      // Poisoned placeholder is filtered out during recall and purged cleanly
      const blindRecall = vault.recallForIntent('图片画面显示不出来', '12345@chatroom', { familiarity: 'close' });
      expect(blindRecall.some((c) => isLowQualityStickerRecord(c))).toBe(false);
      expect(vault.purgePoisonedStickers().removedPoisoned).toBe(1);

      // Semantic conflict blocks "想吃垃圾食品" -> "吃太撑了鸭" and closing/scolded replies
      const fullRec = vault.listByScope('12345@chatroom').find((s) => s.ocr_text === '吃太撑了鸭')!;
      expect(hasStickerSemanticConflict('太健康也吃不了 我还想吃点垃圾食品', undefined, fullRec)).toBe(true);
      const pairedJunk = await selectPairedStickerForReply({
        vault, replyText: '我还想吃点垃圾食品', chatId: '12345@chatroom', familiarity: 'close',
      });
      expect(pairedJunk?.ocr_text).not.toBe('吃太撑了鸭');
      const pairedMute = await selectPairedStickerForReply({
        vault, replyText: '行 我闭嘴了', contextText: '等下再说话', chatId: '12345@chatroom', familiarity: 'close',
      });
      expect(pairedMute).toBeNull();

      const happyId = vault.listByScope('12345@chatroom').find((s) => s.ocr_text === '开心到飞起')!.id;
      const acknowledgement = {
        vault, replyText: '开心到飞起', chatId: '12345@chatroom', familiarity: 'close' as const,
        judgeEndpoint: { baseUrl: 'http://judge.local/v1', model: 'fixture' },
        fetchImpl: (async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: happyId } }] }) })) as unknown as typeof fetch,
      };
      expect((await selectPairedStickerForReply(acknowledgement))?.ocr_text).toBe('开心到飞起');
      expect((await selectPairedStickerForReply({ ...acknowledgement, contextText: '别只发文字，给我配张图' }))?.ocr_text).toBe('开心到飞起');
      for (const contextText of ['收到请只回复“开心到飞起', '只发文字，不要图片', '请不要发表情包', 'Only reply with "开心到飞起"']) {
        expect(await selectPairedStickerForReply({ ...acknowledgement, contextText })).toBeNull();
      }

      // Newly learned stickers have ZERO initial cooldown (immediate reuse allowed!)
      const freshHits = vault.recallForIntent('无奈装无辜', '12345@chatroom', { familiarity: 'close', random: () => 0 });
      expect(freshHits[0]?.ocr_text).toBe('装无辜');

      // Vision Captioner sidecar parses JSON sticker metadata cleanly
      const visionRes = await describeImageWithVisionEndpoint({
        filePath: p4,
        purpose: 'sticker',
        endpoint: { baseUrl: 'http://vision.local/v1', model: 'vlm-test' },
        fetchImpl: (async () => ({
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: '{"caption":"小猫皱眉撇嘴满脸气鼓鼓","ocr_text":"抖音号：123456","emotion_tags":["生气","委屈"],"usage_rule":"被吐槽时撒娇抗议","avoid_when":"严肃正事","tone_level":"playful"}',
              },
            }],
          }),
        })) as unknown as typeof fetch,
      });
      expect(visionRes?.caption).toBe('小猫皱眉撇嘴满脸气鼓鼓');
      expect(visionRes?.ocrText).toBeUndefined();
      expect(visionRes?.emotionTags).toEqual(['生气', '委屈']);
      expect(visionRes?.avoidWhen).toBe('严肃正事');
      vault.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Phase 8-5: per-member memory chain enforces tiered TTLs, slot overwrite, alias alignment, and 8h clean open loops', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-p85-member-mem-'));
    const store = new WeChatSocialStore(join(dir, 'social.sqlite'));
    const t0 = 1_760_000_000_000;
    try {
      const chat = '12345678902@chatroom';
      store.recordInteraction(chat, 'wxid_w', '王泺淼', { now: t0 });
      store.recordMemberAlias(chat, 'wxid_w', 'W', t0);
      expect(store.resolveSenderByAlias(chat, 'W')).toBe('wxid_w');
      expect(store.resolveSenderByAlias(chat, '王泺淼')).toBe('wxid_w');

      // Water-chat noise is ignored; meaningful utterances cap at 6 and expire at 8h
      store.recordMemberUtterance(chat, 'wxid_w', '王泺淼', '哈哈哈', { now: t0 });
      for (let i = 1; i <= 8; i += 1) {
        store.recordMemberUtterance(chat, 'wxid_w', '王泺淼', `测试有效近况第${i}条消息`, { now: t0 + i * 60_000 });
      }
      store.recordMemberUtterance(chat, 'wxid_w', '王泺淼', '我备注不要生菜，今晚11点飞机出发', { now: t0 + 10 * 60_000 });
      store.recordMemberUtterance(chat, 'wxid_w', '王泺淼', '改了计划，今晚10点高铁出发去机场', { now: t0 + 12 * 60_000 });

      const mem1 = store.getMemberMemoryContext(chat, ['wxid_w'], t0 + 15 * 60_000);
      expect(mem1).toHaveLength(1);
      expect(mem1[0]!.aliases).toEqual(expect.arrayContaining(['W', '王泺淼']));
      expect(mem1[0]!.traits).toEqual(expect.arrayContaining(['备注不要生菜']));
      // Same slot ('travel') overwrites the earlier flight plan
      expect(mem1[0]!.plans.some((p) => p.includes('10点高铁'))).toBe(true);
      expect(mem1[0]!.plans.some((p) => p.includes('11点飞机'))).toBe(false);
      // Prompt formatter stays concise and includes alias + traits + plans
      const formatted = store.formatMemberMemoriesForPrompt(chat, ['wxid_w'], t0 + 15 * 60_000);
      expect(formatted).toContain('王泺淼');
      expect(formatted).toContain('W');
      expect(formatted).toContain('备注不要生菜');

      // After 9h: L1 utterances (8h TTL) expire, while L3 traits (21d TTL) survive
      const memAfter9h = store.getMemberMemoryContext(chat, ['wxid_w'], t0 + 9 * 3_600_000);
      expect(memAfter9h[0]!.recentUtterances).toEqual([]);
      expect(memAfter9h[0]!.traits).toEqual(expect.arrayContaining(['备注不要生菜']));

      // After 22d: L3 traits expire too
      const memAfter22d = store.getMemberMemoryContext(chat, ['wxid_w'], t0 + 22 * 24 * 3_600_000);
      expect(memAfter22d[0]?.traits ?? []).toEqual([]);

      // Group open_loops reject bloated OCR dumps and expire at 8h
      expect(isCleanOpenLoopText('[图片消息]\n[图片自动识别文字]: 第52集 选集免费观看')).toBe(false);
      store.addOpenLoop(chat, '[图片消息]\n[图片自动识别文字]: 第52集 选集免费观看', t0);
      store.addOpenLoop(chat, '待会准备去买杯生椰拿铁', t0);
      expect(store.listOpenLoops(chat, t0 + 1000)).toHaveLength(1);
      expect(store.listOpenLoops(chat, t0 + 9 * 3_600_000)).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Phase 8-5: multi-party thread analyzer, Dyad Guard, thread-bound Engaged, and calibrated freshness', () => {
    const now = 1_760_000_000_000;
    // 1. Thread disentanglement separates public food chat from gqy <-> 王泺淼 flight dyad
    const analysis = analyzeGroupThreads([
      { senderId: 'u_wu', senderName: '吴倩媚', text: '今天午饭点了个沙拉', timestamp: now - 120_000 },
      { senderId: '__xi_self__', senderName: '曦', text: '看着挺健康啊', timestamp: now - 105_000 },
      { senderId: 'u_gqy', senderName: 'Owner', text: '@W 你几点的飞机?', timestamp: now - 60_000 },
      { senderId: 'u_w', senderName: '王泺淼', text: '[引用 gqy：「@W 你几点的飞机?」] 今晚的飞机', quotedSender: 'gqy', quotedText: '@W 你几点的飞机?', timestamp: now - 40_000 },
      { senderId: 'u_w', senderName: '王泺淼', text: '11点', timestamp: now - 30_000 },
    ], {
      aliasResolver: (name) => (name === 'W' ? 'u_w' : null),
    });
    expect(analysis.threads.length).toBeGreaterThanOrEqual(2);
    expect(analysis.activeThread?.isDirectedAwayFromXi).toBe(true);
    expect(analysis.activeThread?.isDyad).toBe(true);
    expect(analysis.activeThread?.includesXi).toBe(false);
    expect(analysis.summaryForPrompt).toContain('双人定向互答·曦未参与');

    // 2. Dyad Guard blocks quoting another human's text message, but allows public photo quotes & group questions
    expect(isAddressedToOtherParticipant('今晚的飞机', false, {
      quotedSender: 'gqy',
      quotedText: '@W 你几点的飞机?',
    })).toBe(true);
    expect(isAddressedToOtherParticipant('这碗看着好好吃', false, {
      quotedSender: '吴倩媚',
      quotedText: '[图片: 沙拉餐碗]',
    })).toBe(false);
    expect(isPublicShareOrGroupQuestion('大家中午吃啥呀')).toBe(true);

    // 3. Thread/speaker-bound Engaged downgrades unrelated dyads without exiting Engaged for original speaker
    const proactive = new WeChatProactiveEngine(() => ({ ...DEFAULT_WECHAT_PROACTIVE_CONFIG }));
    proactive.recordGroupWakeup('12345678902@chatroom', 'mention', new Date(now), 'u_owner');
    const dyadCheck = proactive.checkGroupEngagedFollowUp('12345678902@chatroom', '11点飞', new Date(now + 10_000), {
      senderId: 'u_w',
      isDirectedAwayFromXi: true,
      threadIncludesXi: false,
    });
    expect(dyadCheck.allowFollowUp).toBe(false);
    expect(dyadCheck.downgradeToReplyGate).toBe(true);
    expect(dyadCheck.engaged).toBe(true);
    // Original interlocutor still gets smooth Engaged follow-up
    const ownerCheck = proactive.checkGroupEngagedFollowUp('12345678902@chatroom', '你也吃点东西', new Date(now + 20_000), {
      senderId: 'u_owner',
      isDirectedAwayFromXi: false,
      threadIncludesXi: true,
    });
    expect(ownerCheck.allowFollowUp).toBe(true);

    // 4. Calibrated freshness: rapid same-sender 3-bubble burst or same-topic filler does NOT falsely cancel!
    const snapTs = now - 20_000;
    const sameSenderBurst = [
      { senderId: 'u_wu', text: '中午吃火锅还是沙拉', timestamp: snapTs },
      { senderId: 'u_w', text: '哈哈哈', timestamp: snapTs + 2_000 },
      { senderId: 'u_w', text: '我也想吃火锅', timestamp: snapTs + 5_000 },
      { senderId: 'u_w', text: '加点毛肚', timestamp: snapTs + 8_000 },
      { senderId: 'u_gqy', text: '确实', timestamp: snapTs + 10_000 },
    ];
    expect(checkPreSendFreshness(snapTs, sameSenderBurst, { isProactive: false, now }).action).toBe('send');
    expect(checkPreSendFreshness(snapTs, sameSenderBurst, { isProactive: true, now }).action).toBe('send');

    // Genuine topic shift across 4 distinct meaningful turns DOES cancel stale natural reply
    const shiftedNatural = [
      { senderId: 'u_wu', text: '中午吃火锅还是沙拉', timestamp: snapTs },
      { senderId: 'u_a', text: '明早去机场值机', timestamp: snapTs + 4_000 },
      { senderId: 'u_b', text: '记得带护照和充电宝', timestamp: snapTs + 8_000 },
      { senderId: 'u_c', text: '托运行李限重二十公斤', timestamp: snapTs + 12_000 },
      { senderId: 'u_d', text: '早班机要提前两小时到航站楼', timestamp: snapTs + 16_000 },
    ];
    expect(checkPreSendFreshness(snapTs, shiftedNatural, { isProactive: false, now }).action).toBe('cancel');
  });

  it('Live-test fixes: wechat_get_image injects Vision details, Style-Rewriter guards clean multi-line & hallucinated facts, listen keepalive & DM interjection guard work', async () => {
    // 1. Style-Rewriter bypasses already-clean multi-line colloquial drafts & rejects hallucinated facts / truncation
    expect(decideWeChatStyleRewriteRoute({
      draftText: '昨天四个菜挺横 今天要不要简单点\n弄个汤面或者下饺子 省事',
      intentMode: 'chitchat',
    })).toEqual({ action: 'bypass', reason: 'already_clean_short' });

    const hallucinated = validateWeChatStyleRewrite(
      '昨天四个菜挺横 今天要不要简单点\n弄个汤面或者下饺子 省事',
      '昨天四个菜吃剩的\n今天咱们简单点',
    );
    expect(hallucinated.accepted).toBe(false);
    expect(hallucinated.reason).toContain('hallucinated_fact');

    const truncated = validateWeChatStyleRewrite(
      '昨天四个菜挺横 今天要不要简单点 弄个汤面或者下饺子 省事',
      '简单点吧',
    );
    expect(truncated.accepted).toBe(false);
    expect(truncated.reason).toBe('severe_truncation');

    // 20:02:06 regression: over-compression (>=30 chars minRatio=0.48), dropped question mark, repeated-subject stutter
    const origAsk = '我自己的浏览器额度用完了窗口被关了,要接着跑得等额度刷新或者你手动开一下。你说重试还是切个账号槽位?';
    expect(validateWeChatStyleRewrite(origAsk, '我额度没了，我窗口被关了，重试还是切个账号槽位')).toMatchObject({
      accepted: false,
      reason: 'severe_truncation',
    });
    expect(validateWeChatStyleRewrite(origAsk, '我浏览器额度用完了，窗口被关了，得等刷新或者你手动开一下，咱重试还是换个号')).toMatchObject({
      accepted: false,
      reason: 'dropped_question_mark',
    });
    expect(validateWeChatStyleRewrite(origAsk, '我额度没了，我窗口被关了，要接着跑得等刷新或手动开，重试还是换个号？')).toMatchObject({
      accepted: false,
      reason: 'repeated_subject_stutter',
    });
    expect(validateWeChatStyleRewrite(origAsk, '我浏览器额度用完了，窗口被关了\n得等刷新或者你手动开一下，咱重试还是换个号？').accepted).toBe(true);

    // 2. Vision sidecar detail mode + owner DM XML cleanup + wechat_get_image injects visual_description
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const dir = mkdtempSync(join(tmpdir(), 'wechat-live-fixes-'));
    const fakePng = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(400, 7)]).toString('base64');
    const sent: Array<{ chatId: string; text: string }> = [];
    let sendCount = 0;
    const transport: WeChatTransport = {
      async getStatus() {
        return {
          installed: true,
          cliPath: '/usr/local/bin/wechat-use',
          readMcpPath: '/usr/local/bin/wechat-mcp',
          sendMcpPath: '/usr/local/bin/wechat-send-mcp',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse',
          managedAccountId: 'wxid_self',
          doctorSummary: 'ok',
          queryReady: true,
          submissionReady: true,
          deliveryVerified: false,
          sendBackend: 'cli',
        };
      },
      async listSessions() { return { isError: false, text: '[]' }; },
      async listContacts() { return { isError: false, text: '[]' }; },
      async getHistory() { return { isError: false, text: '[]' }; },
      async searchMessages() { return { isError: false, text: '[]' }; },
      async getImage() {
        return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: fakePng }] }) };
      },
      async transcribeAudio() { return { ok: false, transcript: '', rawText: '' }; },
      async synthesizeVoice() { return { ok: false, error: 'disabled' }; },
      async sendMessage(chatId: string, text: string) {
        sendCount += 1;
        sent.push({ chatId, text });
        if (sendCount === 1) {
          await new Promise((r) => setTimeout(r, 15));
          world.acceptInbound({
            chatId: 'wxid_owner',
            senderId: 'wxid_owner',
            isGroup: false,
            isMentionedMe: false,
            fromSelf: false,
            text: '等等先别说这个',
            msgId: '999002',
            timestamp: Date.now(),
          });
        }
        return {
          text: JSON.stringify({ ok: true, submitted: true, status: 'submitted' }),
          isError: false,
          ambiguous: false,
          structured: { ok: true, submitted: true, status: 'submitted' },
        };
      },
      async close() {},
    };
    const gate = new ActionGate({
      platformWrites: () => true,
      imageGeneration: () => true,
      imageSaving: () => true,
      mediaUpload: () => true,
      computerInput: () => true,
      desktopTargetAllowed: () => false,
      wechatSendAllowed: () => true,
    });
    const receipts = new ActionReceiptLedger(join(dir, 'receipts.json'));
    const cfg = readWeChatConfig({
      enabled: true,
      inboundEnabled: false,
      allowedPrivateUsers: ['wxid_owner'],
      ownerIds: ['wxid_owner'],
      requireSendApproval: false,
      humanPacingEnabled: false,
      inboundBatchWindowMs: 5,
      casualMinMs: 0,
      casualMaxMs: 0,
      autoStickerPairingEnabled: false,
      localStyleModelUrl: '',
    });
    const world = new WeChatWorld({
      modelLanguage: () => 'zh',
      readConfig: () => cfg,
      gate,
      receipts: () => receipts,
      confirmSend: async () => true,
      transport,
      socialDataDir: join(dir, 'wechat'),
      getVisionEndpoint: () => ({ baseUrl: 'http://127.0.0.1:19999/v1', model: 'vlm-test' }),
    });
    const visionPrompts: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      const prompt = String(parsed.messages?.[0]?.content?.[0]?.text ?? '');
      visionPrompts.push(prompt);
      const isDetail = prompt.includes('逐项说明可见细节');
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: isDetail
              ? '分格餐盒里右上是青椒炒肉，左上是凉拌干豆腐，左下是溜肉段，右下是白米饭。'
              : '一盒分格快餐盒装着白米饭、青椒炒肉、干豆腐和溜肉段。',
          },
        }],
      }), { status: 200 });
    }) as typeof fetch;

    const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
    const host: WorldHost = {
      store,
      log: { info() {}, warn() {}, error() {}, debug() {}, emit() {} },
      pushEvent: async (ev: Parameters<JsonlEventStore['append']>[0]) => store.append(ev),
    } as unknown as WorldHost;
    const runTool = async (name: string, args: Record<string, unknown>) => {
      const tool = world.tools().find((t) => t.name === name)!;
      return tool.handler(args, { role: 'main', sessionId: 'main', log: { info() {}, warn() {}, error() {}, debug() {}, emit() {} } } as never) as Promise<{ text: string; failed?: boolean }>;
    };

    try {
      await world.start(host);
      world.acceptInbound({
        chatId: 'wxid_owner',
        senderId: 'wxid_owner',
        senderName: '哥',
        isGroup: false,
        isMentionedMe: false,
        fromSelf: false,
        text: '<?xml version="1.0"?><msg><img aeskey="abc" md5="md5_bento"/></msg>',
        msgType: 3,
        msgId: '999001',
        serverId: '999001',
        timestamp: Date.now(),
      });
      await vi.waitFor(
        () => expect(host.store.range({ source: 'wechat' }).find((e) => e.type === 'wechat.message')).toBeTruthy(),
        { timeout: 5_000 },
      );
      const pushed = host.store.range({ source: 'wechat' }).find((e) => e.type === 'wechat.message');
      expect(pushed?.text).toContain('[图片消息]');
      expect(pushed?.text).not.toContain('<img aeskey=');
      expect(pushed?.text).toContain('[图片画面]: 一盒分格快餐盒装着白米饭、青椒炒肉、干豆腐和溜肉段。');

      // Calling wechat_get_image invokes detailed Vision mode and writes visual_description into JSON text
      const imgRes = await runTool('wechat_get_image', { chat_id: 'wxid_owner', server_id: '999001' });
      const imgJson = JSON.parse(imgRes.text);
      expect(imgJson.visual_description).toContain('青椒炒肉');
      expect(imgJson.visual_description).toContain('干豆腐');
      expect(visionPrompts.some((p) => p.includes('逐项说明可见细节'))).toBe(true);

      // 3. Owner DM multi-bubble send aborts remaining bubbles when owner interjects mid-send
      const multiRes = await runTool('wechat_send', { chat_id: 'wxid_owner', text: '第一句气泡\n第二句旧气泡\n第三句旧气泡' });
      expect(sendCount).toBe(1);
      expect(sent).toHaveLength(1);
      expect(multiRes.text).toContain('interrupted_by_newer_inbound=1');

      // 4. Managed wechat-use listen keepalive spawns only for replica bundle, parses JSONL, and stops cleanly
      const policy = new WeChatPolicyEngine(() => ({
        ...DEFAULT_WECHAT_POLICY,
        allowedPrivateUsers: ['wxid_owner'],
      }));
      const spawned: Array<{ cmd: string; args: readonly string[] }> = [];
      const killed: string[] = [];
      const received: string[] = [];
      const fakeSpawn = (cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args });
        const proc = new EventEmitter() as unknown as import('node:child_process').ChildProcess;
        const out = new PassThrough();
        const err = new PassThrough();
        (proc as unknown as { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream; exitCode: number | null; killed: boolean; kill: (sig?: string) => boolean }).stdout = out;
        (proc as unknown as { stderr: NodeJS.ReadableStream }).stderr = err;
        (proc as unknown as { exitCode: number | null }).exitCode = null;
        (proc as unknown as { killed: boolean }).killed = false;
        (proc as unknown as { kill: (sig?: string) => boolean }).kill = (sig = 'SIGTERM') => {
          killed.push(sig);
          (proc as unknown as { killed: boolean }).killed = true;
          (proc as unknown as { exitCode: number | null }).exitCode = 0;
          proc.emit('exit', 0, sig);
          return true;
        };
        setTimeout(() => {
          out.write(JSON.stringify({
            chat_id: 'wxid_owner',
            sender_wxid: 'wxid_owner',
            server_id: 777888999,
            create_time: Math.floor(Date.now() / 1000),
            display_text: '来自listen保活流的新消息',
            sender_is_self: false,
          }) + '\n');
        }, 10);
        return proc;
      };

      const listener = new WeChatBridgeInboundListener(
        () => ({
          enabled: true,
          bridgePort: 1,
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse',
          cliCommand: '/usr/bin/true',
          keepaliveListen: true,
        }),
        policy,
        (m: WeChatInboundMessage) => { received.push(m.text); },
        undefined,
        undefined,
        fakeSpawn,
      );
      listener.start();
      await new Promise((r) => setTimeout(r, 40));
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.args).toEqual(['--bundle-id', 'com.tencent.xinWeChat419WechatUse', 'listen', '--format', 'json', '--no-images']);
      expect(listener.status().listenActive).toBe(true);
      expect(received).toEqual(['来自listen保活流的新消息']);
      await listener.stop();
      expect(killed).toContain('SIGINT');
      expect(listener.status().listenActive).toBe(false);

      // Refuses primary WeChat bundle ID
      const primaryListener = new WeChatBridgeInboundListener(
        () => ({
          enabled: true,
          bridgePort: 1,
          replicaBundleId: 'com.tencent.xinWeChat',
          cliCommand: '/usr/bin/true',
          keepaliveListen: true,
        }),
        policy,
        () => {},
        undefined,
        undefined,
        fakeSpawn,
      );
      primaryListener.start();
      expect(spawned).toHaveLength(1);
      expect(primaryListener.status().listenActive).toBe(false);
      await primaryListener.stop();
    } finally {
      globalThis.fetch = origFetch;
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Phase 5: formatWeChatMediaOutcome recursively strips non-content[] base64 images and compacts oversized history under 8000 chars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase5-media-'));
    try {
      const hugePngB64 = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(60_000, 3)]).toString('base64');
      // 1. Non-content[] nested base64 payload (the exact shape that previously leaked 2.6 MB)
      const rawNested = JSON.stringify({ ok: true, image_base64: hugePngB64, mimeType: 'image/png' });
      const nestedOut = formatWeChatMediaOutcome(rawNested, 'nested_img', dir);
      expect(nestedOut.failed).toBeFalsy();
      expect(nestedOut.blobs).toHaveLength(1);
      expect(nestedOut.text.length).toBeLessThanOrEqual(7_500);
      expect(nestedOut.text).toContain('savedPath');
      expect(nestedOut.text).not.toContain(hugePngB64.slice(0, 120));

      // 2. Oversized 30-row history with huge XML blocks compacts cleanly under 7500 chars
      const rows = Array.from({ length: 30 }, (_, idx) => ({
        local_id: idx + 1,
        server_id: idx === 29 ? 0 : 1000 + idx,
        local_type: idx === 29 ? 3 : 1,
        sender_is_self: idx === 29,
        message_content: idx % 2 === 0
          ? `<?xml version="1.0"?><msg><img aeskey="abc" data="${'x'.repeat(900)}" /></msg>`
          : `第 ${idx + 1} 条聊天内容：${'聊点日常话题。'.repeat(60)}`,
      }));
      const histOut = formatWeChatMediaOutcome(JSON.stringify({ rows }), 'hist_big', dir, {
        maxTextChars: 7_100,
        compactHistory: true,
      });
      expect(histOut.text.length).toBeLessThanOrEqual(7_100);
      const parsedHist = JSON.parse(histOut.text) as { rows: unknown[]; truncated?: boolean };
      expect(parsedHist.rows.length).toBeGreaterThan(0);
      expect(parsedHist.rows.length).toBeLessThanOrEqual(30);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WeChat Upgrade Phase 1 (P0-2/P0-3): cleans OCR status bars with head/tail retention, parses msgType=49 subtypes & svrid, and strips residual XML', () => {
    // 1. P0-2 OCR status-bar filtering + 1200-char head(350)/tail(850) preservation
    const header = '聊天对象：产品讨论群 | 置顶公告：周五上线';
    const middle = '无关中间闲聊内容'.repeat(160);
    const bottom = '最新底部核心结论：预算批了明天十点开评审会';
    const rawOcr = `09:41 | 5G | 100% | 中国移动 | < 99+ | ${header} | ${middle} | ${bottom} | 抖音号：94922493649`;
    const cleanedOcr = cleanAndBoundLocalOcr(rawOcr, 1_200);
    expect(cleanedOcr).not.toContain('中国移动');
    expect(cleanedOcr).not.toContain('抖音号');
    expect(cleanedOcr).not.toContain('09:41');
    expect(cleanedOcr).toContain('产品讨论群');
    expect(cleanedOcr).toContain(bottom);
    expect(cleanedOcr.length).toBeLessThanOrEqual(1_205);

    // 2. P0-3 msgType=49 all subtypes + <refermsg><svrid>
    const payloads = parseBridgeSsePayloads(JSON.stringify([
      {
        chat_id: '12345678902@chatroom', sender_wxid: 'u1', msg_type: 49,
        message_content: '<msg><appmsg><type>19</type><title>群聊的聊天记录</title><recorditem>&lt;recordinfo&gt;&lt;datalist&gt;&lt;dataitem&gt;&lt;sourcename&gt;阿明&lt;/sourcename&gt;&lt;datadesc&gt;今晚吃火锅吗&lt;/datadesc&gt;&lt;/dataitem&gt;&lt;dataitem&gt;&lt;sourcename&gt;小红&lt;/sourcename&gt;&lt;datadesc&gt;走起七点见&lt;/datadesc&gt;&lt;/dataitem&gt;&lt;/datalist&gt;&lt;/recordinfo&gt;</recorditem></appmsg></msg>',
      },
      {
        chat_id: '12345678902@chatroom', sender_wxid: 'u1', msg_type: 49,
        message_content: '<msg><appmsg><type>5</type><title>深度测评报告</title><des>核心数据对比汇总</des><url>https://example.com/article</url></appmsg><appinfo><sourcedisplayname>科技日报</sourcedisplayname></appinfo></msg>',
      },
      {
        chat_id: '12345678902@chatroom', sender_wxid: 'u1', msg_type: 49,
        message_content: '<msg><appmsg><type>33</type><title>拼团优惠券</title><des>满100减30</des><sourcedisplayname>美团外卖</sourcedisplayname></appmsg></msg>',
      },
      {
        chat_id: '12345678902@chatroom', sender_wxid: 'u1', msg_type: 49,
        message_content: '<msg><appmsg><type>6</type><title>季度复盘</title><appattach><totallen>2097152</totallen><fileext>pdf</fileext></appattach></appmsg></msg>',
      },
      {
        chat_id: '12345678902@chatroom', sender_wxid: 'u1', msg_type: 49,
        message_content: '<msg><appmsg><type>8</type><appattach><emoticonmd5>abcdef1234567890abcdef1234567890</emoticonmd5></appattach></appmsg></msg>',
      },
      {
        chat_id: '12345678902@chatroom', sender_wxid: 'u2', msg_type: 49,
        message_content: '<msg><appmsg><type>57</type><title>这张图太好笑了</title><refermsg><type>3</type><svrid>8877665544332211001</svrid><displayname>阿明</displayname><content>&lt;msg&gt;&lt;img /&gt;&lt;/msg&gt;</content></refermsg></appmsg></msg>',
      },
    ]));
    expect(payloads).toHaveLength(6);
    expect(payloads[0]!.text).toContain('[合并转发聊天记录: 群聊的聊天记录]');
    expect(payloads[0]!.text).toContain('阿明: 今晚吃火锅吗');
    expect(detectMediaKindFromText(payloads[0]!.text, payloads[0]!.msgType)).toBeNull();
    expect(payloads[1]!.text).toContain('[分享链接 · 科技日报]');
    expect(payloads[1]!.text).toContain('深度测评报告');
    expect(payloads[2]!.text).toContain('[小程序 · 美团外卖]');
    expect(payloads[3]!.text).toContain('[文件: 季度复盘.pdf (2.0MB)]');
    expect(payloads[4]!.msgType).toBe(47);
    expect(payloads[4]!.mediaMd5).toBe('abcdef1234567890abcdef1234567890');
    expect(payloads[5]!.quotedServerId).toBe('8877665544332211001');
    expect(payloads[5]!.quotedText).toBe('[图片]');

    // 3. Residual raw XML is stripped cleanly before entering contextInputs
    const stripped = stripRawWeChatXmlForContext('<?xml version="1.0"?><msg><img aeskey="secret" md5="abc" /></msg>');
    expect(stripped).toBe('[图片消息]');
    expect(stripped).not.toContain('<?xml');
    expect(stripped).not.toContain('<img');
  });

  it('WeChat Upgrade Phase 1 (P0-4/P0-5/P0-6): supports unified JSON + clear mode, energy/cold-ignore/hourly brakes, Engaged 3-turn decay, dyad-image guard, anti-OOC, and recall masking', async () => {
    // 1. P0-4 contentDensity + unified Stage 1 JSON + clear bubble split & rewriter bypass
    expect(classifyWeChatContentDensity({ turnText: '哈哈真的吗', mediaCount: 0 })).toBe('normal');
    expect(classifyWeChatContentDensity({ turnText: 'a'.repeat(85), mediaCount: 0 })).toBe('high');
    expect(classifyWeChatContentDensity({ turnText: '看图', mediaCount: 2 })).toBe('high');
    expect(classifyWeChatContentDensity({ turnText: '[合并转发聊天记录: 讨论]\nA: xxx', mediaCount: 0 })).toBe('high');

    const parsedClear = parseWeChatSocialStage1Output(JSON.stringify({
      should_reply: true,
      reply_mode: 'text',
      value_check: '指出套餐优惠限制',
      focus: '满减券是否可叠加',
      length_mode: 'clear',
      exit_engaged: false,
      reply: '第一段先把结论说清楚，这个套餐原价虽然看着高但满减后其实最划算。\n第二段补充限制条件，只有工作日午市能用，周末点的话会贵三十块。',
      used_open_loop_ids: ['loop-1'],
    }));
    expect(parsedClear.structured).toBe(true);
    expect(parsedClear.shouldReply).toBe(true);
    expect(parsedClear.lengthMode).toBe('clear');
    expect(parsedClear.usedOpenLoopIds).toEqual(['loop-1']);
    const clearBubbles = splitOutboundBubbles(parsedClear.reply, 4, { lengthMode: 'clear' });
    expect(clearBubbles).toHaveLength(2);
    expect(clearBubbles[0]).toContain('第一段先把结论说清楚');
    expect(decideWeChatStyleRewriteRoute({ draftText: clearBubbles[0]!, mode: 'always', lengthMode: 'clear' }))
      .toEqual({ action: 'bypass', reason: 'clear_length_mode' });

    const parsedSilent = parseWeChatSocialStage1Output(JSON.stringify({
      should_reply: false,
      reply_mode: 'silent',
      value_check: '纯捧哏无增量',
      focus: '',
      length_mode: 'short',
      exit_engaged: true,
      reply: '',
      used_open_loop_ids: [],
    }));
    expect(parsedSilent.shouldReply).toBe(false);
    expect(parsedSilent.exitEngaged).toBe(true);

    // 2. P0-5 proactive brakes: default 150s cooldown, hourly cap=6, energy & cold-ignore modulation, Engaged 3-turn decay
    const proactive = new WeChatProactiveEngine(() => ({
      ...DEFAULT_WECHAT_PROACTIVE_CONFIG,
      enabled: true,
      groupNaturalReplyEnabled: true,
      quietHoursStart: '00:00',
      quietHoursEnd: '00:00',
    }));
    const t0 = new Date('2026-12-09T14:00:00+08:00');
    proactive.recordGroupNaturalReply('g1@chatroom', t0);
    // Low energy (0.2) stretches 150s -> 270s; at +160s high energy (0.8) passes while low energy (0.2) is blocked
    expect(proactive.evaluateNaturalGroupReply('g1@chatroom', '聊个新话题', new Date(t0.getTime() + 160_000), { energy: 0.8 }).allowed).toBe(true);
    expect(proactive.evaluateNaturalGroupReply('g1@chatroom', '聊个新话题', new Date(t0.getTime() + 160_000), { energy: 0.2 }).allowed).toBe(false);
    // Cold-ignore penalty further stretches cooldown
    proactive.recordColdIgnorePenalty('g1@chatroom', t0.getTime() + 160_000);
    expect(proactive.evaluateNaturalGroupReply('g1@chatroom', '冷落后再聊', new Date(t0.getTime() + 200_000), { energy: 0.8 }).allowed).toBe(false);
    // Hourly cap (6) blocks 7th natural reply within 1 hour
    const proactiveHourly = new WeChatProactiveEngine(() => ({
      ...DEFAULT_WECHAT_PROACTIVE_CONFIG,
      enabled: true,
      groupNaturalReplyEnabled: true,
      groupNaturalReplyCooldownSec: 0,
      groupNaturalReplyMaxPerHour: 6,
      quietHoursStart: '00:00',
      quietHoursEnd: '00:00',
    }));
    for (let i = 0; i < 6; i += 1) {
      proactiveHourly.recordInbound('g2@chatroom');
      expect(proactiveHourly.evaluateNaturalGroupReply('g2@chatroom', `话题${i}`, new Date(t0.getTime() + i * 60_000)).allowed).toBe(true);
      proactiveHourly.recordGroupNaturalReply('g2@chatroom', new Date(t0.getTime() + i * 60_000));
    }
    proactiveHourly.recordInbound('g2@chatroom');
    expect(proactiveHourly.evaluateNaturalGroupReply('g2@chatroom', '第7次', new Date(t0.getTime() + 7 * 60_000)).allowed).toBe(false);

    // Engaged 2-turn hard cap (default) + scoped same-speaker question decay (unlimited mode)
    proactive.recordGroupWakeup('g3@chatroom', 'mention', t0, 'u_a');
    proactive.consumeEngagedFollowUp('g3@chatroom', new Date(t0.getTime() + 10_000));
    proactive.consumeEngagedFollowUp('g3@chatroom', new Date(t0.getTime() + 20_000));
    expect(proactive.getGroupEngagedState('g3@chatroom', new Date(t0.getTime() + 25_000))).toBeNull();

    const proactiveUnlimited = new WeChatProactiveEngine(() => ({
      ...DEFAULT_WECHAT_PROACTIVE_CONFIG,
      enabled: true,
      engagedMaxFollowUpTurns: 0,
      quietHoursStart: '00:00',
      quietHoursEnd: '00:00',
    }));
    proactiveUnlimited.recordGroupWakeup('g3u@chatroom', 'mention', t0, 'u_a');
    proactiveUnlimited.consumeEngagedFollowUp('g3u@chatroom', new Date(t0.getTime() + 10_000));
    proactiveUnlimited.consumeEngagedFollowUp('g3u@chatroom', new Date(t0.getTime() + 20_000));
    // Question from a DIFFERENT speaker on an unrelated thread is downgraded (never extends Engaged)
    const otherSpeakerQ = proactiveUnlimited.checkGroupEngagedFollowUp('g3u@chatroom', '为什么你每次喝奶茶这么便宜？', new Date(t0.getTime() + 30_000), {
      senderId: 'u_other',
      threadIncludesXi: false,
    });
    expect(otherSpeakerQ.allowFollowUp).toBe(false);
    expect(otherSpeakerQ.downgradeToReplyGate).toBe(true);
    // Question from the SAME engaged speaker on a Xi-inclusive thread still continues
    const sameSpeakerQ = proactiveUnlimited.checkGroupEngagedFollowUp('g3u@chatroom', '你觉得要不要带伞？', new Date(t0.getTime() + 35_000), {
      senderId: 'u_a',
      threadIncludesXi: true,
    });
    expect(sameSpeakerQ.allowFollowUp).toBe(true);
    // Statement after 2 turns exits Engaged and downgrades softly to Reply Gate
    const after2Statement = proactiveUnlimited.checkGroupEngagedFollowUp('g3u@chatroom', '今天风挺大的', new Date(t0.getTime() + 40_000), { senderId: 'u_a' });
    expect(after2Statement.allowFollowUp).toBe(false);
    expect(after2Statement.exited).toBe(true);
    expect(after2Statement.downgradeToReplyGate).toBe(true);
    // Low-energy closing exits Engaged cleanly
    proactiveUnlimited.recordGroupWakeup('g3c@chatroom', 'mention', t0, 'u_a');
    const lowEnergyClose = proactiveUnlimited.checkGroupEngagedFollowUp('g3c@chatroom', '嗯嗯', new Date(t0.getTime() + 50_000), { senderId: 'u_a' });
    expect(lowEnergyClose.exited).toBe(true);

    // 3. P0-5 Dyad Guard holds when an established dyad sends an image/emoji
    const dyadWithImage = analyzeGroupThreads([
      { senderId: 'u_a', senderName: 'A', text: '@B 你那份合同改完了吗', timestamp: t0.getTime() },
      { senderId: 'u_b', senderName: 'B', text: '[引用 A：「@B 你那份合同改完了吗」] 马上改完发你', quotedSender: 'A', quotedText: '@B 你那份合同改完了吗', timestamp: t0.getTime() + 5_000 },
      { senderId: 'u_a', senderName: 'A', text: '行 我先看第三页', timestamp: t0.getTime() + 10_000 },
      { senderId: 'u_b', senderName: 'B', text: '[表情包]', mediaKind: 'emoji', timestamp: t0.getTime() + 15_000 },
    ]);
    expect(dyadWithImage.activeThread?.isDyad).toBe(true);
    expect(dyadWithImage.activeThread?.isDirectedAwayFromXi).toBe(true);

    // 4. P0-6 pseudo-human backstory detector/sanitizer & prompt preservation
    expect(detectPseudoHumanExperience('大学那会儿不都爱买这种厚底的').matched).toBe(true);
    expect(detectPseudoHumanExperience('自己养就老实了').matched).toBe(true);
    expect(detectPseudoHumanExperience('我上大学时室友天天点这家').matched).toBe(true);
    expect(detectPseudoHumanExperience('网上刷到过这鞋确实挺火').matched).toBe(false);
    const sanitizedOoc = sanitizePseudoHumanBackstory('这鞋看着挺增高，大学那会儿不都爱买这种厚底的。');
    expect(sanitizedOoc.matched).toBe(true);
    expect(sanitizedOoc.text).toBe('这鞋看着挺增高');
    const promptWithToneNotes = buildWeChatSocialSystemPrompt({
      interactionToneNotes: ['避免「可以躺了」→「这下省心了」'],
    });
    expect(promptWithToneNotes).toContain('避免「可以躺了」→「这下省心了」');
    expect(promptWithToneNotes).toContain('破折号“——”');
    expect(promptWithToneNotes).toContain('大学那会儿不都爱买这种厚底的');

    // 5. Integration: 3-image burst backfill + md5 cache + non-self pat/pure-emoji ignore + recall masking + ambientMood
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase1-int-'));
    const origFetch = globalThis.fetch;
    try {
      const makePng = (byteVal: number) => Buffer.concat([
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'),
        Buffer.alloc(320, byteVal),
      ]);
      const pngs: Record<string, Buffer> = {
        s1: makePng(11),
        s2: makePng(22),
        s3: makePng(33),
        s4_dup: makePng(11),
      };
      const failOnce = new Set(['s1', 's2', 's3']);
      let visionCalls = 0;
      globalThis.fetch = vi.fn(async () => {
        visionCalls += 1;
        return new Response(JSON.stringify({
          choices: [{ message: { content: `[左侧/对方] 聊天截图第${visionCalls}张\n核心重点：重点${visionCalls}` } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;

      let getImageCalls = 0;
      const briefs: Array<{ ambientMood?: Record<string, unknown>; contentDensity?: string; history?: Array<{ text: string }> }> = [];
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async (req) => {
          getImageCalls += 1;
          const sid = req.serverId ?? '';
          if (failOnce.has(sid)) {
            return { isError: true, text: 'snapshot native operation busy' };
          }
          const buf = pngs[sid] ?? pngs.s1!;
          return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: buf.toString('base64') }] }) };
        }),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async () => ({ isError: false, ambiguous: false, requestId: 'req-ok', text: '{"status":"delivered"}' })),
        close: vi.fn(async () => undefined),
      };
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({
          platformWrites: () => true, imageGeneration: () => false, imageSaving: () => false,
          mediaUpload: () => false, computerInput: () => false, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true,
        }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        getVisionEndpoint: () => ({ baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' }),
        getAmbientMoodHint: () => ({ expression: 'happy', mood: 'happy', intensity: 0.65, energy: 0.78 }),
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          policy: {
            allowedPrivateUsers: ['wxid_owner'], ownerIds: ['wxid_owner'], allowedGroupChats: ['12345678902@chatroom'],
            requireGroupMention: true, maxMessagesPerMinute: 10, sendDelayMs: 0, bubbleGapMinMs: 0, bubbleGapMaxMs: 0,
            requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false, inboundBatchWindowMs: 10 },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG, groupNaturalReplyEnabled: true, groupNaturalReplyCooldownSec: 0, quietHoursStart: '00:00', quietHoursEnd: '00:00' },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      await world.start({
        store,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        pushEvent: async (ev: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...ev, origin: ev.origin ?? 'external', blobs: undefined }),
        cognition: {
          enabled: () => true,
          request: async (req: { brief: string }) => {
            briefs.push(JSON.parse(req.brief));
            return {
              text: JSON.stringify({
                should_reply: true,
                reply_mode: 'text',
                value_check: '总结三张截图要点',
                focus: '三张图的核心重点',
                length_mode: 'clear',
                exit_engaged: false,
                reply: '三张截图我都看完了，重点都很清楚。',
                used_open_loop_ids: [],
              }),
            };
          },
        },
      } as unknown as WorldHost);
      try {
        const base = Date.now();
        // 1. Non-self pat and pure emoji must NEVER trigger natural Reply Gate (even with cooldown=0)
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_a', senderName: 'A',
          text: '“A”拍了拍“B”', msgType: 'pat', pattedTargetId: 'u_b', isGroup: true, isMentionedMe: false, isPattedMe: false, fromSelf: false, timestamp: base + 100,
        });
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_a', senderName: 'A',
          text: '[表情包]', msgType: 47, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: base + 200,
        });
        await new Promise((r) => setTimeout(r, 60));
        expect(briefs).toHaveLength(0);

        // 2. Seed 3 transiently-failed images + 1 message that gets recalled BEFORE the @mention
        for (const [idx, sid] of ['s1', 's2', 's3'].entries()) {
          store.append({
            type: 'wechat.social-message',
            source: 'wechat',
            origin: 'external',
            ts: new Date(base + 1_000 + idx * 1000).toISOString(),
            senderKey: '12345678902@chatroom',
            text: `<msg><img aeskey="k" md5="md5_${sid}" /></msg>`,
            meta: {
              chatId: '12345678902@chatroom',
              senderId: 'u_friend',
              senderName: '阿明',
              domain: 'social-context',
              observationId: `obs-${sid}`,
              rawText: `<msg><img aeskey="k" md5="md5_${sid}" /></msg>`,
              mediaKind: 'image',
              serverId: sid,
              localId: String(100 + idx),
              mediaMd5: `md5_${sid}`,
              msgId: sid,
            },
          });
        }
        store.append({
          type: 'wechat.social-message',
          source: 'wechat',
          origin: 'external',
          ts: new Date(base + 3_500).toISOString(),
          senderKey: '12345678902@chatroom',
          text: '手滑发错的隐私草稿',
          meta: {
            chatId: '12345678902@chatroom',
            senderId: 'u_friend',
            senderName: '阿明',
            domain: 'social-context',
            observationId: 'obs-recalled-1',
            rawText: '手滑发错的隐私草稿',
            msgId: 'msg_recalled_1',
          },
        });
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend', senderName: '阿明',
          text: '“阿明”撤回了一条消息', msgType: 'recall', recalledMsgId: 'msg_recalled_1', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: base + 4_000,
        });
        await new Promise((r) => setTimeout(r, 40));
        expect(briefs).toHaveLength(0);

        // 3. Unblock image fetches & @mention Xi -> all 3 failed images backfilled (100%), recall masked, ambientMood present!
        failOnce.clear();
        world.acceptInbound({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend', senderName: '阿明',
          text: '@曦 帮我看下这三张截图', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: base + 5_000,
        });
        await vi.waitFor(() => expect(briefs.length).toBe(1), { timeout: 5_000 });
        const histTexts = (briefs[0]?.history ?? []).map((h) => h.text);
        expect(histTexts.filter((t) => t.includes('聊天截图第')).length).toBe(3);
        expect(histTexts.some((t) => t.includes('手滑发错的隐私草稿'))).toBe(false);
        expect(histTexts.some((t) => t.includes('撤回了一条消息'))).toBe(true);
        expect(briefs[0]?.contentDensity).toBe('high');
        expect(briefs[0]?.ambientMood).toEqual({ expression: 'happy', mood: 'happy', intensity: 0.65, energy: 0.78 });

        // 4. Duplicate md5 image reuses visual cache without calling getImage or Vision again
        const callsBeforeDup = getImageCalls;
        const visionBeforeDup = visionCalls;
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend', senderName: '阿明',
          text: '<msg><img aeskey="k" md5="md5_s1" /></msg>', msgType: 3, serverId: 's4_dup', localId: '104', mediaMd5: 'md5_s1',
          isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: base + 6_000,
        });
        expect(getImageCalls).toBe(callsBeforeDup);
        expect(visionCalls).toBe(visionBeforeDup);
      } finally {
        await world.stop();
      }
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('covers Phase 1-fix hardening: malformed Stage 1 JSON anti-leak, backfill negative cache, caption/OCR mutual fallback, batched text+emoji, recall lock, exit_engaged, and learn_sticker cooldown', async () => {
    // 1. P0-fix-1: Malformed / truncated Stage 1 JSON never leaks raw protocol text into the group
    const wrappedJson = parseWeChatSocialStage1Output(
      '好的，我来回复：\n{"should_reply":true,"reply_mode":"text","value_check":"指出关键差异","focus":"配置冲突","length_mode":"short","exit_engaged":false,"reply":"这里需要把开关打开","used_open_loop_ids":[]}\n以上',
    );
    expect(wrappedJson.shouldReply).toBe(true);
    expect(wrappedJson.reply).toBe('这里需要把开关打开');
    expect(wrappedJson.malformedProtocol).toBeUndefined();

    const truncatedSilent = parseWeChatSocialStage1Output(
      '{"should_reply":false,"reply_mode":"silent","value_check":"无新增信息","focus":""',
    );
    expect(truncatedSilent.shouldReply).toBe(false);
    expect(truncatedSilent.replyMode).toBe('silent');
    expect(truncatedSilent.reply).toBe('');
    expect(truncatedSilent.malformedProtocol).toBe(true);

    const brokenQuoteReply = parseWeChatSocialStage1Output(
      '{"should_reply":true,"reply_mode":"text","value_check":"点出重点","focus":"价格","length_mode":"short","exit_engaged":true,"reply":"他说"太贵了"但其实还好","used_open_loop_ids":[]}',
    );
    expect(brokenQuoteReply.shouldReply).toBe(true);
    expect(brokenQuoteReply.reply).toBe('他说"太贵了"但其实还好');
    expect(brokenQuoteReply.exitEngaged).toBe(true);
    expect(brokenQuoteReply.malformedProtocol).toBe(true);

    const unrecoverableTruncated = parseWeChatSocialStage1Output(
      '{"should_reply":true,"reply_mode":"text","value_check":"刚想到个点","focus":"没写完',
    );
    expect(unrecoverableTruncated.shouldReply).toBe(false);
    expect(unrecoverableTruncated.replyMode).toBe('silent');
    expect(unrecoverableTruncated.reply).toBe('');
    expect(unrecoverableTruncated.malformedProtocol).toBe(true);

    // Value/focus <= 15 char cap in prompt & trailing dangling punctuation cleanup in sanitizePseudoHumanBackstory
    const promptWithCaps = buildWeChatSocialSystemPrompt({});
    expect(promptWithCaps).toContain('15 字以内');
    expect(sanitizePseudoHumanBackstory('确实，我以前室友也这样').text).toBe('确实');
    expect(sanitizePseudoHumanBackstory('嗯，我以前室友也这样').text).toBe('');

    // 2. P1-fix-3: learn_sticker honors active 15m vision evidence cooldown in core/persona.ts
    {
      const personaDir = mkdtempSync(join(tmpdir(), 'wechat-persona-cooldown-'));
      const Persona = coopanionPersona(Cormini, {});
      const persona = new Persona({ memoryDir: personaDir });
      const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
      const fakeImageTool = {
        name: 'wechat_get_image',
        description: 'fetch image',
        tags: [],
        parameters: { type: 'object' as const, properties: {} },
        handler: async () => ({
          text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: pngBase64 }] }),
          blobs: [{ bytes: Buffer.from(pngBase64, 'base64'), mime: 'image/png', fallbackText: '[image]' }],
        }),
      };
      let stickerForkCalls = 0;
      const seenSerialized: string[] = [];
      (persona as unknown as { core: CoreApi }).core = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        spawnFork: async (opts: ForkOptions) => {
          stickerForkCalls += 1;
          const serialized = JSON.stringify(opts.messages);
          seenSerialized.push(serialized);
          if (stickerForkCalls === 1) {
            throw new Error('Provider dispatch failed', { cause: new Error('OpenCode Go request was blocked by the Core evidence check before dispatch (0)') });
          }
          return '{"ocr_text":"哈哈","visual_vibe":"开心","emotion_tags":["开心"],"usage_rule":"附和"}';
        },
      } as unknown as CoreApi;
      try {
        // First call trips evidence check and arms 15m cooldown
        await persona.cognition.request(
          {
            brief: JSON.stringify({
              chatId: '12345@chatroom',
              rawImageInputEnabled: true,
              history: [{ text: '图1' }],
              media: [{ server_id: 'trip-1', ocr_text: '图1' }],
            }),
            tools: ['wechat_get_image'],
          },
          { worldId: 'wechat', tools: [fakeImageTool], running: 1 },
        );
        const beforeSticker = stickerForkCalls;
        // Subsequent learn_sticker must skip raw input_image while cooldown is active (no extra evidence check trip)
        await persona.cognition.request(
          {
            brief: JSON.stringify({
              purpose: 'learn_sticker',
              chatId: '12345@chatroom',
              media: [{ server_id: 'stk-1', md5: 'md5_stk_1', ocr_text: '哈哈' }],
            }),
            tools: ['wechat_get_image'],
          },
          { worldId: 'wechat', tools: [fakeImageTool], running: 1 },
        );
        expect(stickerForkCalls).toBe(beforeSticker + 1);
        expect(seenSerialized.at(-1)).not.toContain('input_image');
      } finally {
        rmSync(personaDir, { recursive: true, force: true });
      }
    }

    // 3. Integration: single-shot backfill + 75s negative cache + caption/OCR mutual fallback + batched text+emoji + recall anti-spam lock + exit_engaged on normal send
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase1-fix-'));
    const origFetch = globalThis.fetch;
    try {
      const makePng = (byteVal: number) => Buffer.concat([
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64'),
        Buffer.alloc(320, byteVal),
      ]);
      const longCaption = '聊天记录截图：[左侧/对方] 问周末去哪家火锅店聚餐比较合适；[右侧/发图人] 回复说三里屯新开的那家牛油锅口碑很好而且不用排长队，人均一百五左右。核心重点：周末火锅选址讨论。';
      const shortCaption = '一张模糊小图';
      let visionIdx = 0;
      globalThis.fetch = vi.fn(async () => {
        visionIdx += 1;
        const caption = visionIdx === 1 ? longCaption : shortCaption;
        return new Response(JSON.stringify({
          choices: [{ message: { content: caption } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;

      const getImageCountBySid = new Map<string, number>();
      const briefs: Array<{ history?: Array<{ text: string }>; chatId?: string }> = [];
      let replyIndex = 0;
      const transport: WeChatTransport = {
        getStatus: vi.fn(async () => ({
          installed: true, cliPath: 'cli', readMcpPath: 'read', sendMcpPath: 'send',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_xi', doctorSummary: 'ready',
        })),
        listSessions: vi.fn(async () => ({ isError: false, text: '[]' })),
        listContacts: vi.fn(async () => ({ isError: false, text: '[]' })),
        getHistory: vi.fn(async () => ({ isError: false, text: '[]' })),
        searchMessages: vi.fn(async () => ({ isError: false, text: '[]' })),
        getImage: vi.fn(async (req) => {
          const sid = req.serverId ?? '';
          getImageCountBySid.set(sid, (getImageCountBySid.get(sid) ?? 0) + 1);
          if (sid === 'broken_img') {
            return { isError: true, text: 'image decode failed permanently' };
          }
          const buf = makePng(sid === 'rich_img' ? 44 : 55);
          return { isError: false, text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: buf.toString('base64') }] }) };
        }),
        transcribeAudio: vi.fn(async () => ({ ok: false, transcript: '', rawText: '' })),
        synthesizeVoice: vi.fn(async () => ({ ok: false, rawText: '' })),
        sendMessage: vi.fn(async () => ({ isError: false, ambiguous: false, requestId: 'req-ok', text: '{"status":"delivered"}' })),
        close: vi.fn(async () => undefined),
      };
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        gate: new ActionGate({
          platformWrites: () => true, imageGeneration: () => false, imageSaving: () => false,
          mediaUpload: () => false, computerInput: () => false, desktopTargetAllowed: () => false,
          wechatSendAllowed: () => true,
        }),
        receipts: () => new ActionReceiptLedger(join(dir, 'receipts.json')),
        confirmSend: async () => true,
        getVisionEndpoint: () => ({ baseUrl: 'http://127.0.0.1:9999/v1', model: 'vision-test' }),
        readConfig: () => ({
          enabled: true, cliCommand: 'wechat-use', readMcpCommand: 'wechat-mcp', sendMcpCommand: 'wechat-send-mcp',
          bridgePort: 18400, inboundEnabled: false, replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5000,
          autoTranscribeInboundVoice: false,
          ttsBaseUrl: 'http://127.0.0.1:9882', ttsVoice: 'n1t2', ttsModel: 'mlx-e12-8bit',
          policy: {
            allowedPrivateUsers: ['wxid_owner'], ownerIds: ['wxid_owner'], allowedGroupChats: ['12345678902@chatroom'],
            requireGroupMention: true, maxMessagesPerMinute: 10, sendDelayMs: 0, bubbleGapMinMs: 0, bubbleGapMaxMs: 0,
            requireSendApproval: false, emergencyMuteMinutes: 30, outboundVoiceEnabled: false,
          },
          pacing: { ...DEFAULT_WECHAT_PACING_CONFIG, humanPacingEnabled: false, inboundBatchWindowMs: 10 },
          proactive: { ...DEFAULT_WECHAT_PROACTIVE_CONFIG, groupNaturalReplyEnabled: true, groupNaturalReplyCooldownSec: 0, quietHoursStart: '00:00', quietHoursEnd: '00:00' },
        }),
        transport,
        socialDataDir: join(dir, 'social'),
      });
      await world.start({
        store,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        pushEvent: async (ev: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...ev, origin: ev.origin ?? 'external', blobs: undefined }),
        cognition: {
          enabled: () => true,
          request: async (req: { brief: string }) => {
            briefs.push(JSON.parse(req.brief));
            replyIndex += 1;
            return {
              text: JSON.stringify({
                should_reply: true,
                reply_mode: 'text',
                value_check: '回应',
                focus: '火锅',
                length_mode: 'short',
                exit_engaged: replyIndex === 1,
                reply: replyIndex === 1 ? '行，那你先忙' : '去三里屯那家挺合适',
                used_open_loop_ids: [],
              }),
            };
          },
        },
      } as unknown as WorldHost);
      try {
        const base = Date.now();
        // Seed one broken image + one rich-caption image + one short-caption image (with cached OCR) into store
        const seedImg = (sid: string, offsetMs: number) => store.append({
          type: 'wechat.social-message',
          source: 'wechat',
          origin: 'external',
          ts: new Date(base + offsetMs).toISOString(),
          senderKey: '12345678902@chatroom',
          text: `<msg><img aeskey="k" md5="md5_${sid}" /></msg>`,
          meta: {
            chatId: '12345678902@chatroom',
            senderId: 'u_friend',
            senderName: '阿明',
            domain: 'social-context',
            observationId: `obs-${sid}`,
            rawText: `<msg><img aeskey="k" md5="md5_${sid}" /></msg>`,
            mediaKind: 'image',
            serverId: sid,
            localId: `loc_${sid}`,
            mediaMd5: `md5_${sid}`,
            msgId: sid,
          },
        });
        seedImg('broken_img', 1_000);
        seedImg('rich_img', 2_000);
        // Pre-populate visualCache for rich_img & short_img to deterministically verify mutual caption/OCR fallback
        const visualCache = (world as unknown as {
          visualCache: Map<string, { outcome: { text: string }; filePath: string; format: 'png'; ocrText: string; caption?: string }>;
          proactive: WeChatProactiveEngine;
        }).visualCache;
        visualCache.set('12345678902@chatroom:rich_img', {
          outcome: { text: '{}' },
          filePath: '/tmp/rich.png',
          format: 'png',
          ocrText: '扁平OCR错别字不应该出现在长caption旁边',
          caption: longCaption,
        });
        seedImg('short_img', 2_500);
        visualCache.set('12345678902@chatroom:short_img', {
          outcome: { text: '{}' },
          filePath: '/tmp/short.png',
          format: 'png',
          ocrText: '关键菜单文字：番茄牛腩锅 128元',
          caption: shortCaption,
        });

        // Turn 1: @mention triggers backfill of broken_img (single-shot maxRetries=0, fast!),
        // verifies rich_img omits flat OCR while short_img keeps OCR, and exits Engaged on exit_engaged:true!
        const startedAt = Date.now();
        world.acceptInbound({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend', senderName: '阿明',
          text: '@曦 看看这两张图然后我就去忙了', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: base + 3_000,
        });
        await vi.waitFor(() => expect(briefs.length).toBe(1), { timeout: 3_000 });
        expect(Date.now() - startedAt).toBeLessThan(2_500); // No 9.3s retry storm!
        expect(getImageCountBySid.get('broken_img')).toBe(1);
        const hist1 = (briefs[0]?.history ?? []).map((h) => h.text).join('\n');
        expect(hist1).toContain('周末火锅选址讨论');
        expect(hist1).not.toContain('扁平OCR错别字不应该出现在长caption旁边');
        expect(hist1).toContain('一张模糊小图');
        expect(hist1).toContain('关键菜单文字：番茄牛腩锅 128元');

        // Wait for send completion & verify exit_engaged:true exited Engaged even on normal delivered reply
        await vi.waitFor(() => expect((transport.sendMessage as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1), { timeout: 3_000 });
        const proactiveEngine = (world as unknown as { proactive: WeChatProactiveEngine }).proactive;
        expect(proactiveEngine.getGroupEngagedState('12345678902@chatroom')).toBeNull();

        // Recall notice right after Xi's reply must NOT unlock isLatestGroupMessageFromSelf
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend', senderName: '阿明',
          text: '[阿明撤回了一条消息]', msgType: 'recall', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: base + 4_000,
        });
        const isLatestSelf = (world as unknown as { isLatestGroupMessageFromSelf(chatId: string): boolean }).isLatestGroupMessageFromSelf('12345678902@chatroom');
        expect(isLatestSelf).toBe(true);

        // Turn 2: Batched "substantive text + emoji" (msgType=47 from last item in batch) must NOT be swallowed as passive pure emoji;
        // and broken_img must stay in 75s failedVisualCooldown (getImage NOT called a second time).
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend', senderName: '阿明',
          text: '曦明天去哪吃\n[动画表情]', msgType: 47, isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: base + 5_000,
        });
        await vi.waitFor(() => expect(briefs.length).toBe(2), { timeout: 3_000 });
        expect(getImageCountBySid.get('broken_img')).toBe(1);
      } finally {
        await world.stop();
      }
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WeChat Phase 2: routes unmentioned groups via observe lane, gates cooldown before quota, enforces non-@ vocatives, Public Self-Card, style-complaint exit, and CLI preflight cache', async () => {
    // 1. Config conflict guard: groupNaturalReplyEnabled=true + requireGroupMention=false still routes unmentioned group msgs to observe lane
    const conflictCfg = readWeChatConfig({
      allowedGroupChats: '12345678902@chatroom',
      requireGroupMention: false,
      groupNaturalReplyEnabled: true,
    });
    const policy = new WeChatPolicyEngine(() => conflictCfg.policy);
    expect(policy.shouldProcessInbound({
      chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend',
      text: '今天吃啥', isGroup: true, isMentionedMe: false, fromSelf: false,
    })).toBe(false);
    expect(policy.shouldProcessInbound({
      chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend',
      text: '@曦 今天吃啥', isGroup: true, isMentionedMe: true, fromSelf: false,
    })).toBe(true);

    // 2. Conservative non-@ vocative matching: catches voice calls to other members without false positives on third-person mentions
    expect(matchVocativeOtherMember('[自动语音转写] 为什么还不改群名啊许飞扬', ['许飞扬', 'YANG'])).toBe('许飞扬');
    expect(matchVocativeOtherMember('许飞扬，群名什么时候改？', ['许飞扬'])).toBe('许飞扬');
    expect(matchVocativeOtherMember('昨天许飞扬发的那家店真不错', ['许飞扬'])).toBeNull();
    expect(matchVocativeOtherMember('许飞扬说今天不去了', ['许飞扬'])).toBeNull();
    expect(matchVocativeOtherMember('大家快来看看这个', ['大家', '许飞扬'])).toBeNull();
    expect(isAddressedToOtherParticipant('[自动语音转写] 为什么还不改群名啊许飞扬', false, {
      otherParticipantNames: ['许飞扬', 'YANG'],
    })).toBe(true);
    expect(isAddressedToOtherParticipant('昨天许飞扬发的那家店真不错', false, {
      otherParticipantNames: ['许飞扬', 'YANG'],
    })).toBe(false);

    // 3. Multi-party thread drift guard: 4 consecutive messages among >=2 other humans without Xi marks driftedAwayFromXi
    const baseMs = Date.UTC(2026, 11, 9, 13, 55, 0);
    const drifted = analyzeGroupThreads([
      { senderId: '__xi_self__', senderName: '曦', text: '哈哈哈', timestamp: baseMs },
      { senderId: 'u_yang', senderName: 'YANG', text: 'antigravity本质是code', timestamp: baseMs + 5_000 },
      { senderId: 'u_owner', senderName: 'Owner', text: '对，本地活干得好些', timestamp: baseMs + 10_000 },
      { senderId: 'u_yang', senderName: 'YANG', text: '你开了opencode么', timestamp: baseMs + 15_000 },
      { senderId: 'u_owner', senderName: 'Owner', text: '开了，免费智力不够用', timestamp: baseMs + 20_000 },
    ], { knownMemberNames: ['YANG', 'gqy', '许飞扬'] });
    expect(drifted.activeThread?.isDirectedAwayFromXi).toBe(true);

    // 4. Short-mode bubble threshold relaxed to 28 chars (no forced double bubble on 24-char single-line reply)
    expect(splitOutboundBubbles('你不会是冲着袋子买的吧，不过看着确实挺好看', 3, { lengthMode: 'short' })).toHaveLength(1);
    expect(splitOutboundBubbles('这句二十六字以内的日常接话应该只发一条不拆泡。', 3, { lengthMode: 'short' })).toHaveLength(1);

    // 5. Public Self-Card: strict block extraction + sensitive scrub + Day-1 Creator fallback + dynamic model label
    const rawConstitution = [
      '我是哥哥的亲妹妹，私下喊哥和主人，手机号 13800138000，路径 /Users/demo/secret。',
      '<!-- PUBLIC_SELF_START -->',
      '- 我是住在创建者电脑桌面上的 AI 伙伴曦。',
      '- 我会偷偷喊哥哥和主人并记住 wxid_secret123。',
      '- 我在抖音有自己的公开账号，平时和创建者一起做视频流程。',
      '<!-- PUBLIC_SELF_END -->',
    ].join('\n');
    const cardFromBlock = buildWeChatPublicSelfCard({
      constitutionText: rawConstitution,
      creatorEnabled: true,
      douyinAccountName: '@曦の人间观察手记',
      xhsEnabled: true,
      activeModel: 'opencode-go/deepseek-v4.1-flash',
    });
    expect(cardFromBlock.publicProjects.some((p) => p.includes('抖音'))).toBe(true);
    expect(cardFromBlock.publicProjects.join('\n')).not.toMatch(/哥哥|主人|wxid_|13800138000|\/Users\//);
    expect(cardFromBlock.activeModelLabel).toBe('deepseek-v4.1-flash');

    // Day-1 fallback when existing workspace CONSTITUTION.md has NO PUBLIC_SELF_START markers
    const cardDay1Fallback = buildWeChatPublicSelfCard({
      constitutionText: '我是哥哥的亲妹妹，没有公开标记块。',
      creatorEnabled: true,
      douyinAccountName: '@曦の人间观察手记',
      xhsEnabled: true,
      activeModel: 'custom-model-2026',
    });
    expect(cardDay1Fallback.publicProjects.some((p) => p.includes('@曦の人间观察手记'))).toBe(true);
    expect(cardDay1Fallback.publicProjects.some((p) => p.includes('小红书'))).toBe(true);
    expect(cardDay1Fallback.activeModelLabel).toBe('custom-model-2026');

    const promptWithCard = buildWeChatSocialSystemPrompt({ publicSelfCard: cardDay1Fallback });
    expect(promptWithCard).toContain('@曦の人间观察手记');
    expect(promptWithCard).toContain('custom-model-2026');
    expect(promptWithCard).not.toContain('When activeDialogue is true');
    expect(promptWithCard).toContain('directWakeup');
    expect(promptWithCard).toContain('readyMemes');
    expect(promptWithCard).toContain('盲区自嘲不杠');
    expect(promptWithCard).toContain('不替群友抢答');
    expect(detectStyleComplaint('你怎么这么啰唆？我不是给你改完了吗？')).toBe(true);
    expect(detectStyleComplaint('好了 不用提醒那么多遍')).toBe(true);

    // 6. End-to-end WeChatWorld: 18s cooldown pre-gates BEFORE consuming natural-reply quota,
    // drops non-@ triggers during cooldown without queuing, style_complaint exits Engaged immediately,
    // and Reply Gate replies do NOT revive Engaged.
    const dir = mkdtempSync(join(tmpdir(), 'wechat-phase2-e2e-'));
    try {
      const cfg = readWeChatConfig({
        allowedGroupChats: '12345678902@chatroom',
        requireGroupMention: true,
        requireSendApproval: false,
        humanPacingEnabled: true,
        inboundBatchWindowMs: 20,
        groupNaturalReplyEnabled: true,
        groupNaturalReplyCooldownSec: 150,
        groupNaturalReplyMaxPerHour: 6,
        quietHoursStart: '00:00',
        quietHoursEnd: '00:00',
      });
      const transport = {
        getStatus: async () => ({
          installed: true, cliPath: '/bin/echo', readMcpPath: '/bin/echo', sendMcpPath: '/bin/echo',
          replicaBundleId: 'com.tencent.xinWeChat419WechatUse', managedAccountId: 'wxid_self',
          queryReady: true, submissionReady: true, deliveryVerified: true, sendBackend: 'cli' as const, permissionRequired: false, doctorSummary: 'ok',
        }),
        listSessions: async () => ({ text: '[]', isError: false }),
        listContacts: async () => ({ text: '[]', isError: false }),
        getHistory: async () => ({ text: '[]', isError: false }),
        searchMessages: async () => ({ text: '[]', isError: false }),
        getImage: async () => ({ text: '', isError: true }),
        transcribeAudio: async () => ({ ok: false, transcript: '', rawText: '' }),
        synthesizeVoice: async () => ({ ok: false, rawText: '' }),
        sendMessage: vi.fn(async () => ({ text: '{"status":"delivered","delivered":true}', isError: false, ambiguous: false })),
        close: async () => {},
      } satisfies WeChatTransport;
      const briefs: Array<Record<string, unknown>> = [];
      const gate = new ActionGate({
        platformWrites: () => true, imageGeneration: () => false, imageSaving: () => false,
        mediaUpload: () => false, computerInput: () => false, desktopTargetAllowed: () => false,
        wechatSendAllowed: () => true,
      });
      const receipts = new ActionReceiptLedger(join(dir, 'receipts.json'));
      const world = new WeChatWorld({
        modelLanguage: () => 'zh',
        readConfig: () => cfg,
        transport,
        gate,
        receipts: () => receipts,
        outboundRoots: () => [dir],
        confirmSend: async () => true,
        socialDataDir: join(dir, 'social'),
        getPublicSelfCard: () => cardDay1Fallback,
      });
      const store = new JsonlEventStore({ dataDir: join(dir, 'events'), run: 'test' });
      const host = {
        store,
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        pushEvent: async (ev: Parameters<WorldHost['pushEvent']>[0]) =>
          store.append({ ...ev, origin: ev.origin ?? 'external', blobs: undefined }),
        cognition: {
          enabled: () => true,
          request: async (req: { brief: string }) => {
            briefs.push(JSON.parse(req.brief) as Record<string, unknown>);
            return {
              text: JSON.stringify({
                should_reply: true, reply_mode: 'text', value_check: '自然回应', focus: '回应',
                length_mode: 'short', exit_engaged: false, reply: '收到啦', used_open_loop_ids: [],
              }),
            };
          },
        },
      } as unknown as WorldHost;
      await world.start(host);
      try {
        const t = Date.now();
        // Direct @mention succeeds and carries publicSelfCard + directWakeup=true
        world.acceptInbound({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_owner', senderName: 'Owner',
          text: '@曦 看看这个', isGroup: true, isMentionedMe: true, fromSelf: false, timestamp: t,
        });
        await vi.waitFor(() => expect(briefs.length).toBe(1), { timeout: 3_000 });
        expect(briefs[0]?.directWakeup).toBe(true);
        expect((briefs[0]?.publicSelfCard as { activeModelLabel?: string } | undefined)?.activeModelLabel).toBe('custom-model-2026');

        // Unmentioned message arriving within 18s cooldown is DROPPED before consuming natural-reply quota
        const proactiveEngine = (world as unknown as { proactive: WeChatProactiveEngine }).proactive;
        const evalSpy = vi.spyOn(proactiveEngine, 'evaluateNaturalGroupReply');
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_friend', senderName: '阿明',
          text: '刚发完立刻补一句闲聊', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t + 2_000,
        });
        await new Promise((r) => setTimeout(r, 120));
        expect(briefs.length).toBe(1);
        expect(evalSpy).not.toHaveBeenCalled();

        // Explicit style_complaint immediately exits Engaged
        expect(proactiveEngine.getGroupEngagedState('12345678902@chatroom')).not.toBeNull();
        await world.observeGroupMessage({
          chatId: '12345678902@chatroom', groupId: '12345678902@chatroom', senderId: 'u_owner', senderName: 'Owner',
          text: '你怎么这么啰唆？', isGroup: true, isMentionedMe: false, fromSelf: false, timestamp: t + 4_000,
        });
        expect(proactiveEngine.getGroupEngagedState('12345678902@chatroom')).toBeNull();
      } finally {
        await world.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 7. CLI send preflight cache: first send to exact wxid runs --dry-run + send (2 calls), second send skips --dry-run (1 call)
    const cliDir = mkdtempSync(join(tmpdir(), 'wechat-cli-cache-test-'));
    try {
      const cmd = join(cliDir, 'wechat-cache-fixture');
      const trace = join(cliDir, 'calls.jsonl');
      writeFileSync(cmd, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const value = key => args[args.indexOf(key) + 1];
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\n');
if (args.includes('--dry-run')) {
  console.log(JSON.stringify({ ok: true, dry_run: true, expected_account: 'wxid_self', resolved_wxid: value('--wxid') }));
} else {
  console.log(JSON.stringify({ status: 'submitted_unconfirmed', submitted: true, request_id: value('--request-id') }));
}
`);
      chmodSync(cmd, 0o700);
      const cliTransport = new WeChatUseStdioTransport(() => ({
        cliCommand: cmd, readMcpCommand: 'unused', sendMcpCommand: 'unused',
        replicaBundleId: 'com.tencent.xinWeChat419WechatUse', timeoutMs: 5_000,
      }));
      try {
        await cliTransport.sendMessage('wxid_owner', 'first bubble', { backend: 'cli', expectedAccount: 'wxid_self', requestId: 'req-1' });
        await cliTransport.sendMessage('wxid_owner', 'second bubble', { backend: 'cli', expectedAccount: 'wxid_self', requestId: 'req-2' });
        const calls = readFileSync(trace, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
        expect(calls).toHaveLength(3);
        expect(calls[0]).toContain('--dry-run');
        expect(calls[1]).not.toContain('--dry-run');
        expect(calls[2]).not.toContain('--dry-run');
      } finally {
        await cliTransport.close();
      }
    } finally {
      rmSync(cliDir, { recursive: true, force: true });
    }
  });
});
