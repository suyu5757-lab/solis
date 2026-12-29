import { itemText, message, record, functionCall, functionResult, inputItem, reasoningTexts, responseRecords, withText, type ContextRecord, type GenerationEvidenceProof, type Item } from '../protocol/open-responses/context.ts';
import { hasRole, textOf, withoutPastReasoning, responseRequest, usageCounters } from '../protocol/open-responses/context-helpers.ts';
import type { Request, StreamEvent } from '../protocol/open-responses/index.ts';
import { GenerationError, type ResponseClient, type TokenMeters } from './generation.ts';
/**
 * MainLoop 执行 receivesEvents=true 的常驻 session。
 * 内部文本进入 user 消息；外部正文按 eventDelivery 进入合成工具回执（默认）
 * 或同一条 user 消息，不进入 system role。无工具调用的响应或已执行的 endsTurn 工具结束本轮。
 * 交接在稳定回合边界取快照，期间不投递事件；并发交接请求共用事务。
 * Persona 提供交接内容与主动触发策略；Core 在超过模型容量时强制交接，
 * 修复工具配对、限制保留内容大小并重写上下文。
 */
import type {
  CandidateEventSpec,
  CandidateProjector,
  CandidateProjectionEvent,
  CoreConfig,
  ContextHandoffResult,
  ContextHandoffOutcome,
  ContextHandoffSourceExcerpt,
  EvidenceAttachment,
  GenerationEvidenceEnvelope,
  SourceDependencySpan,
  SourceDependencyProof,
  SourceExposureRef,
  SourceIndependentSpan,
  SourceMapSpan,
  HandoffCommitCheck,
  DeferredEventSpec,
  EventEnvelope,
  FrameEventRef,
  EventStore,
  BlobInput,
  BlobRef,
  DeferredRendered,
  World,
  LLMUsage,
  Logger,
  ModelSpec,
  OutputTap,
  Persona,
  PreparedContextHandoff,
  PrefixSegment,
  RunPhase,
  SessionDecl,
  SessionOpeningReason,
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  ToolSchema,
  ToolTag,
  TriggerMode,
  WakeItem,
} from './types.ts';
import { defaultExternalizes } from './types.ts';
import type { WakeBus } from './bus.ts';
import type { SessionLog } from './session.ts';
import type { CoreState } from './state.ts';
import type { SessionHandle, SessionTracker } from './sessions.ts';
import { assembleSystemSegments, type EnvPromptDirs, type WorldPromptTrust } from './prefix.ts';
import { recordToolCall, type ToolCallEntry, type ToolCallLog } from './tool-log.ts';
import type { Transcript } from './transcript.ts';
import { SessionGenerationScope, type GenerationLease } from './generation-scope.ts';
import { currentAnchors, setAnchors, withAnchors } from './log-context.ts';
import { withBlobLines } from './blobs.ts';
import {
  ABORT_INTERRUPTED,
  ABORT_GENERATION_INVALIDATED,
  ABORT_PREEMPTED,
  ABORT_SHUTDOWN,
  ABORT_TOOL_INTERRUPTED,
  INTERRUPTED_WHILE_RUNNING,
  MISSING_RESULT_RESTART,
  NOT_EXECUTED_BARRIER,
  NOT_EXECUTED_INCOMPLETE,
  NOT_EXECUTED_INTERRUPTED,
  GENERATION_INVALIDATED,
  NOT_EXECUTED_LOOP_STOPPED,
  NOT_EXECUTED_STREAM_ABORTED,
  SHUTDOWN_INTERRUPTED,
  TOOL_FAILED_BAD_ARGS,
  UNKNOWN_TOOL,
  eventFrameHeader,
  toolFailed,
  toolFailedBadReturn,
} from './markers.ts';
import { fixPairing, rebuildTail } from './truncate.ts';

import { nowIso, prefixFingerprint, renderEventLines } from './util.ts';
import { combineEvidenceStates, digestText, inspectContextEvidence, inspectRequestEvidence, joinAttemptId, joinResponseAttempt, requestSourcesCurrent, responseIdentityComplete, responseToolOutputs, toolSchemaDigest, trustedToolSchema, validSourceRefs, verifyToolTextOrigins, type SourceDependencyVerifier, type ToolTextTrust } from './evidence.ts';

const SOURCE_INVALID_OUTCOME = '[tool outcome unavailable: source evidence changed]';
const GENERATION_PROOF_DIGEST = /^[a-f0-9]{64}$/;

/** Stable canonical body of a persisted generation proof; used for its digest and merge checks. */
function generationProofCanonical(proof: Omit<GenerationEvidenceProof, 'proofDigest'>): Record<string, unknown> {
  return {
    version: proof.version,
    id: proof.id,
    sessionId: proof.sessionId,
    providerGenerationId: proof.providerGenerationId,
    providerAttemptId: proof.providerAttemptId,
    responseId: proof.responseId,
    requestState: proof.requestState,
    responseJoinState: proof.responseJoinState,
    mappingState: proof.mappingState,
    actualEvidenceUsed: proof.actualEvidenceUsed,
    exposedSources: proof.exposedSources,
    outputMessageDigests: proof.outputMessageDigests,
    outputToolCalls: proof.outputToolCalls,
    ...(proof.outputReasoning !== undefined ? { outputReasoning: proof.outputReasoning } : {}),
    serializedBodyDigest: proof.serializedBodyDigest,
  };
}

function generationProofDigest(proof: Omit<GenerationEvidenceProof, 'proofDigest'>): string {
  return digestText(JSON.stringify(generationProofCanonical(proof)));
}

function sameGenerationProof(left: GenerationEvidenceProof, right: GenerationEvidenceProof): boolean {
  return JSON.stringify(generationProofCanonical(left)) === JSON.stringify(generationProofCanonical(right));
}

/**
 * A recovered proof may only cover the exact persisted item that produced it.
 * Assistant messages, function calls and completed reasoning items are accepted;
 * each is checked against its own digest and the proof's per-item entry.
 */
function proofCoversRecord(proof: GenerationEvidenceProof, record: ContextRecord): boolean {
  if (proof.version !== 1) return false;
  if (!proof.id || !proof.sessionId || !proof.responseId) return false;
  if (proof.requestState !== 'sent' || proof.responseJoinState !== 'matched'
    || proof.mappingState !== 'complete' || proof.actualEvidenceUsed !== 'unknown') return false;
  if (!Array.isArray(proof.exposedSources) || !validSourceRefs(proof.exposedSources)) return false;
  if (!Array.isArray(proof.outputMessageDigests)
    || proof.outputMessageDigests.some(digest => !GENERATION_PROOF_DIGEST.test(digest))) return false;
  if (!Array.isArray(proof.outputToolCalls)
    || proof.outputToolCalls.some(call => !call || typeof call.toolCallId !== 'string'
      || !call.toolCallId.trim() || call.responseId !== proof.responseId
      || call.joinState !== 'matched' || !GENERATION_PROOF_DIGEST.test(call.outputDigest))) return false;
  if (proof.outputReasoning !== undefined && (!Array.isArray(proof.outputReasoning)
    || proof.outputReasoning.some(output => !output || !GENERATION_PROOF_DIGEST.test(output.itemDigest)
      || !GENERATION_PROOF_DIGEST.test(output.summaryDigest) || !GENERATION_PROOF_DIGEST.test(output.contentDigest)))) return false;
  if (!GENERATION_PROOF_DIGEST.test(proof.serializedBodyDigest)
    || !GENERATION_PROOF_DIGEST.test(proof.proofDigest)) return false;
  if (generationProofDigest(proof) !== proof.proofDigest) return false;
  if (record.context.generationEvidenceId !== proof.id) return false;
  if (record.context.responseId !== proof.responseId || record.context.responseStatus !== 'completed') return false;
  const itemDigest = digestText(JSON.stringify(inputItem(record)));
  if (record.context.generationEvidenceItemDigest !== itemDigest) return false;
  const item = record.item;
  if (item.type === 'function_call') {
    return proof.outputToolCalls.filter(call => call.toolCallId === item.call_id
      && call.outputDigest === itemDigest && call.responseId === proof.responseId
      && call.joinState === 'matched').length === 1;
  }
  if (item.type === 'message' && item.role === 'assistant') {
    return proof.outputMessageDigests.filter(digest => digest === itemDigest).length === 1;
  }
  if (item.type === 'reasoning') {
    if (!proof.outputReasoning) return false;
    const matches = proof.outputReasoning.filter(output => output.itemDigest === itemDigest);
    if (matches.length !== 1) return false;
    const texts = reasoningTexts(item);
    return digestText(texts.summary) === matches[0].summaryDigest
      && digestText(texts.content) === matches[0].contentDigest;
  }
  return false;
}


/**
 * 已挂载 World 的当前状态。隐藏不停止 World；事件投递立即停止，
 * 环境前缀与工具表在前缀重建时一同更新，避免保留已不可用工具的说明。
 */
export interface WorldView {
  /** 全部已挂载 World(含被隐藏的) */
  all(): World[];
  /** 当前对 agent 可见的 World */
  visible(): World[];
}

/** 当前工具名称，用于检查工具表是否需要重建。 */
function toolSignature(mod: World): string {
  return mod
    .tools()
    .map((t) => t.name)
    .join(',');
}

/** 按当前活跃端点读取上下文容量与计数，支持模型和端点热更新。 */
export interface ContextFacts {
  /** 输入容量为模型窗口减单轮生成上限；窗口未知时返回 null，Core 不据此限制输入。 */
  hardTokens(): number | null;
  /** 上游还没数过的条目的本地估算(Provider 模块的估算函数,缺席时为字数比例估算)。 */
  estimateTokens(records: readonly ContextRecord[]): number;
  /** 上游拒绝请求的原因是输入超过模型上下文。 */
  contextOverflow(error: GenerationError): boolean;
}

export interface MainLoopDeps {
  cfg: CoreConfig;
  llm: ResponseClient;
  persona: Persona;
  /** 本循环所跑的那个session声明(轮数上限/工具集都从这里实时读) */
  decl: SessionDecl;
  /** 当前活跃端点的模型配置，每轮读取。 */
  spec: () => ModelSpec;
  context: ContextFacts;
  /** 记录落库刻的附件内部化(新字节进日志附件库、已有句柄补 mime);core 提供 */
  blobs: { intern(inputs: readonly (BlobInput | BlobRef)[] | undefined): BlobRef[] | undefined };
  /** 已挂载 World 的**实时**视图(可见性可被运维改;见 WorldView) */
  worlds: WorldView;
  /** 环境提示词的两个覆盖层(包 / 部署);缺席 = 只用 World 自带的模板。 */
  dirs?: EnvPromptDirs;
  worldPromptTrust?: WorldPromptTrust;
  bus: WakeBus;
  session: SessionLog;
  store: EventStore;
  /** Current process run id, used only by the original-event identity verifier. */
  currentRun?: string;
  /** True only for a cursor admitted by WorldHost.pushEvent in this process. */
  wasOriginalEventAdmitted?: (cursor: number) => boolean;
  state: CoreState;
  log: Logger;
  /** session观察注册表(web面板数据源;可选,不接不影响主循环) */
  tracker?: SessionTracker;
  /** 模型工具调用流水(可选;不接则不落盘) */
  toolLog?: ToolCallLog;
  /** 主 session 的只追加副本;交接、清空、前缀重载在这里留边界记录 */
  transcript?: Transcript;
  /** 工具归属的 World id(工具流水的 mod 列);认不出的是Persona自己的工具 */
  toolOwner?: (name: string) => string | undefined;
  toolTextTrust?: ToolTextTrust;
  worldToolOutcomeTrust?: (name: string, outcome: ToolOutcome) => boolean;
  /** Optional progressive tool router: narrows the tool schemas sent per LLM request without altering execution lookup. */
  selectToolsForRequest?: (records: readonly ContextRecord[], schemas: readonly (ToolSchema & { tags: readonly ToolTag[] })[]) => Array<ToolSchema & { tags: readonly ToolTag[] }>;
  requireCompleteEvidence?: boolean;
  trustedToolSchemaDigests?: readonly string[];
  /** 主 session 的 generation 取消边界；未提供时由 loop 自行创建。 */
  generation?: SessionGenerationScope;
  /** Core 的 generation evidence metadata sink。 */
  recordGenerationEvidence?: (envelope: GenerationEvidenceEnvelope) => void;
  /** 同一批内模型失败后重新请求的预算，缺省使用 DEFAULT_RESUBMIT。 */
  resubmit?: ResubmitPolicy;
}

/**
 * 同一批内模型失败后的重新请求策略，沿用已保存的部分输出与工具回执。
 * 仅状态 0、429、5xx 可重新请求；输入超限触发交接，其他 4xx、抢占、
 * 关机和达到轮数上限均结束本批。
 */
export interface ResubmitPolicy {
  /** 允许重新请求的连续失败次数；例如 2 表示第三次连续失败结束本批。 */
  maxConsecutive: number;
  /** 一批内重新请求的总次数上限。 */
  maxPerBatch: number;
  /** 第 n 次连续失败后的等待毫秒数,超出长度取最后一档。 */
  backoffMs: readonly number[];
}
export const DEFAULT_RESUBMIT: ResubmitPolicy = { maxConsecutive: 2, maxPerBatch: 4, backoffMs: [2_000, 10_000] };

/** 单条工具回执超过此长度记 warn。体积归 World 管,core 只观测,不截断。 */
const LARGE_RESULT_WARN_CHARS = 8_000;
/** 删去孤儿回执时日志里保留的正文长度；整条原文在 transcript 里。 */
const ORPHAN_PREVIEW_CHARS = 200;

export interface LoopStatus {
  running: boolean;
  /** 正在执行上下文交接事务(取快照 → Persona策略 → 重建 → 唤醒)。 */
  truncating: boolean;
  messageCount: number;
  /** 下次请求的输入 token 数：上游计数覆盖部分加新增条目估算；无上游计数时全部估算。 */
  estTokens: number;
  context: {
    /** 一次请求能收的输入上限;窗口未知时 null。 */
    hardTokens: number | null;
    /** estTokens 里上游数过的那部分;整份估算时 0。 */
    countedTokens: number;
    keepPastThinking: boolean;
  };
  batchesHandled: number;
  roundsLastBatch: number;
  lastTruncateAt: string | null;
  /** 人工暂停中(WebUI;事件照常落库排队,不投递) */
  paused: boolean;
  /** 当前是否安装了 DeliveryGate。 */
  scheduleBlocked: boolean;
  lastUsage: LLMUsage | null;
  /** 投递水位：最后一条已投递或已了结事件的位置游标。 */
  lastDeliveredCursor: number;
  /** 水位之后该进上下文却还没投递的外部事件数。 */
  behind: number;
  phase: RunPhase;
}

/**
 * 合成外部投递帧使用的保留名称，不注册为工具。
 * 模型返回的同名调用在写入 session 前丢弃，不检查其参数或 id。
 */
const EXTERNAL_EVENT_FRAME = 'external_event_frame';
/** 失败时刻的保留窗口，供 World 查询与恢复通知使用。 */
const STALL_WINDOW_MS = 3_600_000;
/**
 * LLM 连续失败达到此次数时报告 error，恢复后解除告警。该阈值仅控制告警，不改变重试节奏。
 */
const STALL_ALERT_THRESHOLD = 5;
/** 不能注册为工具的名称；模型返回的同名调用不写入 session。 */
export const RESERVED_FRAME_NAMES = new Set<string>([EXTERNAL_EVENT_FRAME]);

interface VerifiedOriginalEvent {
  cursor: number;
  run: string;
  textDigest: string;
  span: { start: number; end: number; digest: string };
}

type OriginalEventCheck =
  | { ok: true; ref: VerifiedOriginalEvent }
  | { ok: false; reason: string };

function originalEventClaim(record: ContextRecord): boolean {
  const events = record.context.frame?.events;
  return !!events?.some((event) => event.type === 'desktop-pet.message')
    && (record.context.sourceIndependentSpans ?? []).some((span) => span.origin === 'user-input');
}

/** Checks a retained user-event record against the Core-owned Store and admission set. */
function verifyOriginalEventRecord(
  record: ContextRecord,
  records: readonly ContextRecord[],
  store: EventStore,
  currentRun: string,
  wasAdmitted: (cursor: number) => boolean,
  originalRecords: readonly ContextRecord[],
): OriginalEventCheck {
  const events = record.context.frame?.events;
  if (!events?.length || !originalEventClaim(record)) {
    return { ok: false, reason: 'original-event-frame-shape' };
  }
  const text = textOf(record);
  const spans = record.context.sourceIndependentSpans ?? [];
  let ref: VerifiedOriginalEvent | null = null;
  let previous: (typeof events)[number] | null = null;
  for (const event of events) {
    if (previous) {
      if (event.cursor <= previous.cursor) {
        return { ok: false, reason: 'original-event-cursor-order' };
      }
      if (event.start < previous.start + previous.chars + 1) {
        return { ok: false, reason: 'original-event-offset-order' };
      }
    }
    previous = event;
    if (event.type !== 'desktop-pet.message' || event.source !== 'desktop-pet') continue;
    const end = event.start + event.chars;
    if (!Number.isInteger(event.cursor) || event.cursor < 1
      || !Number.isInteger(event.start) || event.start < 0
      || !Number.isInteger(event.chars) || event.chars <= 0 || end > text.length) {
      return { ok: false, reason: 'original-event-utf16-range' };
    }
    const row = store.get(event.cursor);
    if (!row) return { ok: false, reason: 'original-event-store-missing' };
    if (typeof row.run !== 'string') return { ok: false, reason: 'original-event-run-unknown' };
    if (row.run === currentRun && !wasAdmitted(event.cursor)) {
      return { ok: false, reason: 'original-event-not-admitted' };
    }
    if (row.type !== event.type || row.source !== event.source || row.ts !== event.ts
      || row.origin !== 'external' || row.dependencyOrigin !== 'user-input'
      || row.contextDelivery !== 'deliver' || row.sourceDependencies !== undefined) {
      return { ok: false, reason: 'original-event-envelope-mismatch' };
    }
    if (JSON.stringify(row.tags ?? []) !== JSON.stringify(event.tags ?? [])) {
      return { ok: false, reason: 'original-event-tags-mismatch' };
    }
    const body = text.slice(event.start, end);
    if (body !== row.text) return { ok: false, reason: 'original-event-body-mismatch' };
    const bodyDigest = digestText(row.text);
    const span = spans.find((candidate) =>
      candidate.origin === 'user-input' && candidate.start === event.start
      && candidate.end === end && candidate.digest === bodyDigest);
    if (!span) return { ok: false, reason: 'original-event-span-mismatch' };
    ref = { cursor: event.cursor, run: row.run, textDigest: bodyDigest,
      span: { start: event.start, end, digest: bodyDigest } };
  }
  if (!ref) return { ok: false, reason: 'original-event-type-source' };

  if (record.item.type === 'function_call_output') {
    const callId = record.item.call_id;
    const last = events[events.length - 1];
    if (callId !== `evf_${last.cursor}`) return { ok: false, reason: 'original-event-call-id' };
    const index = records.indexOf(record);
    const call = index > 0 ? records.slice(0, index).reverse().find((candidate) =>
      candidate.item.type === 'function_call' && candidate.item.call_id === callId) : undefined;
    if (!call || call.item.type !== 'function_call' || call.item.name !== EXTERNAL_EVENT_FRAME
      || call.item.arguments !== '{}' || call.item.call_id !== callId
      || call.context.sourceIndependentItemDigest !== digestText(JSON.stringify(inputItem(call)))) {
      return { ok: false, reason: 'original-event-item-pair' };
    }
    const newline = text.indexOf('\n');
    const header = newline >= 0 ? text.slice(0, newline) : text;
    const headerSpan = spans.find((candidate) => candidate.origin === 'core-generated'
      && candidate.start === 0 && candidate.end === header.length
      && candidate.digest === digestText(header));
    if (!headerSpan) return { ok: false, reason: 'original-event-header-span' };
    const headerMatch = /^\[(\d+) new events?\]$/.exec(header);
    const headerCount = headerMatch ? Number(headerMatch[1]) : NaN;
    if (!Number.isSafeInteger(headerCount) || headerCount < 1
      || header !== eventFrameHeader(headerCount)) {
      return { ok: false, reason: 'original-event-header-shape' };
    }
    if (headerCount < events.length) {
      return { ok: false, reason: 'original-event-header-count' };
    }
    if (headerCount === events.length) {
      const expected = [header, ...events.map((event) =>
        text.slice(event.start, event.start + event.chars))].join('\n');
      const contiguous = events.every((event, index) => index === 0
        || event.start === events[index - 1]!.start + events[index - 1]!.chars + 1);
      if (events[0]!.start !== header.length + 1 || !contiguous || text !== expected) {
        return { ok: false, reason: 'original-event-frame-body' };
      }
    } else {
      const original = originalRecords.find((candidate) => candidate.item.id === record.item.id);
      const originalEvents = original?.context.frame?.events ?? [];
      const originalText = original ? textOf(original) : '';
      const originalNewline = originalText.indexOf('\n');
      const originalHeader = originalNewline >= 0 ? originalText.slice(0, originalNewline) : originalText;
      if (!original || originalEvents.length !== headerCount
        || originalHeader !== header
        || !redactedRecord(original, record)) {
        return { ok: false, reason: 'original-event-header-mismatch' };
      }
    }
  } else if (record.item.type !== 'message' || record.item.role !== 'user') {
    return { ok: false, reason: 'original-event-item-shape' };
  }

  return { ok: true, ref };
}

function filterOriginalEventRecords(
  records: readonly ContextRecord[],
  store: EventStore,
  currentRun: string,
  wasAdmitted: (cursor: number) => boolean,
  originalRecords: readonly ContextRecord[] = records,
): ContextRecord[] {
  const rejected = new Set<ContextRecord>();
  const rejectedCallIds = new Set<string>();
  for (const record of records) {
    if (!originalEventClaim(record)) continue;
    const check = verifyOriginalEventRecord(record, records, store, currentRun, wasAdmitted, originalRecords);
    if (check.ok) continue;
    rejected.add(record);
    if (record.item.type === 'function_call_output') rejectedCallIds.add(record.item.call_id);
  }
  return records.filter((record) => !rejected.has(record)
    && !(record.item.type === 'function_call' && rejectedCallIds.has(record.item.call_id)));
}

/** 事件正文的位置元数据；各事件 text 用换行拼接，base 是事件块在整条正文中的起点。 */
function frameEventRefs(events: EventEnvelope[], base: number): FrameEventRef[] {
  let start = base;
  return events.map((e) => {
    const ref: FrameEventRef = { cursor: e.cursor, ts: e.ts, type: e.type, source: e.source, start, chars: e.text.length };
    if (e.tags?.length) ref.tags = e.tags;
    start += e.text.length + 1;
    return ref;
  });
}

/** 一批事件携带的媒体引用,按事件顺序拼接;事件正文的顺序就是分片的顺序。 */
function eventBlobs(events: readonly EventEnvelope[]): BlobRef[] {
  return events.flatMap((e) => e.blobs ?? []);
}

/** 撤回记录的事件类型；meta.cursor 指向被撤回的事件。 */
const WITHDRAWAL_TYPE = 'core.withdrawal';

/** 重启补投的数量上限；仅补投最近事件，更早的事件标记已处理并推进水位。 */
const MAX_REQUEUE = 200;

/**
 * 运行期水位自检周期；检查只报告停滞事实，不自动修复。
 */
const WATERMARK_AUDIT_INTERVAL_MS = 120_000;
/**
 * 水位停滞阈值为 5 分钟，为当前模型轮与分钟级工具执行留出时间。配合 2 分钟巡查周期，发现延迟最多约 7 分钟。
 */
const WATERMARK_STALL_MS = 300_000;
/**
 * 同一投递水位的停滞告警，在首报后 15 分钟和 1 小时各重报一次。
 */
const WATERMARK_RESTATE_MS = [15 * 60_000, 60 * 60_000] as const;

/** 延迟渲染期限；超时项不归档、不投递。 */
const RENDER_DEADLINE_MS = 3000;
/** renderDeferred 超时哨兵(render 合法返回 null,不能拿 null 当超时信号) */
const RENDER_TIMED_OUT = Symbol('render-timed-out');

interface PreparedCandidateProjection {
  source: string;
  origin: EventEnvelope['origin'];
  event: CandidateProjectionEvent;
  sourceCursors: number[];
}

/** 主循环的一轮:模型请求与随后的工具执行。 */
interface Flight {
  /** 取消模型请求。 */
  controller: AbortController;
  /** 合并进 interruptible 工具的 signal。 */
  interrupt: AbortController;
  phase: 'model' | 'tools' | 'done';
  /** 非 reasoning 增量已经外流；此后 preempt 不再取消本轮。 */
  externalized: boolean;
  /** 本轮收到 interrupt:尚未开始的工具调用不执行。 */
  interrupted: boolean;
  abortReason: 'preempt' | 'interrupt' | 'shutdown' | 'generation' | null;
  generationToken: string;
  tap?: OutputTap;
}

function copyEvidenceAt(target: EvidenceAttachment[], source: readonly EvidenceAttachment[] | undefined, offset: number): void {
  for (const attachment of source ?? []) {
    target.push({ ...attachment, segment: { ...attachment.segment, start: attachment.segment.start + offset, end: attachment.segment.end + offset } });
  }
}

function copySourceMapAt(target: SourceMapSpan[], source: readonly SourceMapSpan[] | undefined, offset: number): void {
  for (const span of source ?? []) target.push({ ...structuredClone(span), start: span.start + offset, end: span.end + offset });
}

function completePrefixSourceMap(segment: PrefixSegment): SourceMapSpan[] {
  const text = segment.text;
  if (!text.trim()) return [];
  const spans = segment.sourceMapSpans;
  if (!Array.isArray(spans)) return [{ start: 0, end: text.length, digest: digestText(text), origin: 'unknown-derived' }];
  const covered = new Uint8Array(text.length);
  const result: SourceMapSpan[] = [];
  let previousEnd = 0;
  for (const span of spans) {
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < previousEnd
      || span.end <= span.start || span.end > text.length || span.digest !== digestText(text.slice(span.start, span.end))) {
      return [{ start: 0, end: text.length, digest: digestText(text), origin: 'unknown-derived' }];
    }
    for (let at = span.start; at < span.end; at++) covered[at] = 1;
    result.push(structuredClone(span));
    previousEnd = span.end;
  }
  let start = -1;
  for (let at = 0; at <= text.length; at++) {
    const missing = at < text.length && !/\s/u.test(text[at]!) && covered[at] !== 1;
    if (missing && start < 0) start = at;
    if (!missing && start >= 0) {
      const end = at;
      result.push({ start, end, digest: digestText(text.slice(start, end)), origin: 'unknown-derived' });
      start = -1;
    }
  }
  return result.sort((a, b) => a.start - b.start || a.end - b.end);
}

function independentEventSpans(events: readonly EventEnvelope[], base: number): SourceIndependentSpan[] {
  return frameEventRefs([...events], base).flatMap((ref, index) => events[index]?.dependencyOrigin === 'user-input'
    ? [{ start: ref.start, end: ref.start + ref.chars, digest: digestText(events[index]!.text), origin: 'user-input' as const }]
    : []);
}

function dependencyEventSpans(events: readonly EventEnvelope[], base: number): SourceDependencySpan[] {
  return frameEventRefs([...events], base).flatMap((ref, index) => {
    const event = events[index];
    const proof = event?.sourceDependencies;
    if (!event || !proof || proof.contentDigest !== digestText(event.text)) return [];
    return [{ start: ref.start, end: ref.start + ref.chars, digest: proof.contentDigest, exposedSources: proof.exposedSources, proofId: proof.proofId }];
  });
}

function verifiedDeliveryDependencies(events: readonly EventEnvelope[], verifyDependency: SourceDependencyVerifier,
  validate: Persona['validateEvidenceForRequest'], generationEvidence: readonly GenerationEvidenceEnvelope[]): SourceExposureRef[] | null {
  const records = events.map(event => {
    const dependency = event.sourceDependencies;
    const dependencySpans = dependency?.contentDigest === digestText(event.text)
      ? [{ start: 0, end: event.text.length, digest: dependency.contentDigest, exposedSources: dependency.exposedSources, proofId: dependency.proofId }]
      : [];
    const sourceIndependentSpans = event.dependencyOrigin === 'user-input' && event.text.length > 0
      ? [{ start: 0, end: event.text.length, digest: digestText(event.text), origin: 'user-input' as const }]
      : [];
    return message('user', event.text, {
      ...(event.evidence ? { evidence: event.evidence } : {}),
      ...(event.sourceMapSpans ? { sourceMapSpans: event.sourceMapSpans } : {}),
      ...(dependencySpans.length ? { sourceDependencySpans: dependencySpans } : {}),
      ...(sourceIndependentSpans.length ? { sourceIndependentSpans } : {}),
    });
  });
  const inspection = inspectContextEvidence(records, { verifyDependency, generationEvidence });
  if (inspection.mappingState !== 'complete') return null;
  try {
    return inspection.exposedSources.length === 0 || validate?.(inspection.exposedSources, inspection) === true
      ? inspection.exposedSources : null;
  } catch { return null; }
}

function sourceKey(source: SourceExposureRef): string {
  return JSON.stringify([source.bankId, source.endpoint, source.documentId, source.validatedEpoch,
    source.revisionState, source.validationStatus, source.validationReceipt, source.contentDigest]);
}

function sameSourceSet(left: readonly SourceExposureRef[], right: readonly SourceExposureRef[]): boolean {
  return left.map(sourceKey).sort().join('\n') === right.map(sourceKey).sort().join('\n');
}

function sameSourceContentSet(left: readonly SourceExposureRef[], right: readonly SourceExposureRef[]): boolean {
  const key = (source: SourceExposureRef) => JSON.stringify([
    source.bankId, source.endpoint, source.documentId, source.contentDigest,
  ]);
  return left.map(key).sort().join('\n') === right.map(key).sort().join('\n');
}

/**
 * A heartbeat notice written before the line carried a source map: a user message with no frame,
 * evidence or span of any kind whose whole body is one of the fixed quiet-time lines. Other Host
 * lines (the handoff note, the delivery count, the session opening) have their own recovery path
 * and are not removed here.
 */
const QUIET_LINE_PREFIXES = [
  '[system] 已经安静了 ', '[system] 已安静 ', '[system] Quiet for ',
  // Old alarm notices were deferred as internal World text before they had an admission path.
  '[唤醒器] ', '[alarm] ',
] as const;
function isUnattributedHostLine(record: ContextRecord): boolean {
  if (record.item.type !== 'message' || record.item.role !== 'user') return false;
  const context = record.context;
  if (context.frame || context.ephemeral) return false;
  if (context.evidence?.length || context.sourceMapSpans?.length
    || context.sourceIndependentSpans?.length || context.sourceDependencySpans?.length) return false;
  const text = itemText(record.item).trim();
  return QUIET_LINE_PREFIXES.some(prefix => text.startsWith(prefix));
}

function validRecoveredSources(sources: readonly SourceExposureRef[]): boolean {
  if (!Array.isArray(sources)) return false;
  if (sources.length === 0) return true;
  const tuples = new Set<string>();
  return sources.every(source => {
    if (!source || ![source.bankId, source.endpoint, source.documentId, source.validatedEpoch, source.validationReceipt]
      .every(value => typeof value === 'string' && value.trim())
      || source.validationStatus !== 'validated' || source.revisionState !== 'current'
      || !/^[a-f0-9]{64}$/.test(source.contentDigest)) return false;
    const tuple = JSON.stringify([source.bankId, source.endpoint, source.documentId]);
    if (tuples.has(tuple)) return false;
    tuples.add(tuple);
    return true;
  });
}

function sourceSetContains(superset: readonly SourceExposureRef[], subset: readonly SourceExposureRef[]): boolean {
  const keys = new Set(superset.map(sourceKey));
  return subset.every(source => keys.has(sourceKey(source)));
}

function redactedRecord(original: ContextRecord, candidate: ContextRecord): boolean {
  if (original.item.type !== candidate.item.type
    || (original.item.type !== 'message' && original.item.type !== 'function_call_output')) return false;
  const originalItem = structuredClone(original.item) as Record<string, unknown>;
  const candidateItem = structuredClone(candidate.item) as Record<string, unknown>;
  if (original.item.type === 'message') {
    originalItem.content = '__text__';
    candidateItem.content = '__text__';
  } else {
    originalItem.output = '__text__';
    candidateItem.output = '__text__';
  }
  if (JSON.stringify(originalItem) !== JSON.stringify(candidateItem)) return false;
  const before = itemText(original.item);
  const after = itemText(candidate.item);
  if (before.length !== after.length) return false;
  for (let index = 0; index < before.length; index++) {
    if (before[index] !== after[index] && !/\s/u.test(after[index]!)) return false;
  }

  const originalMeta = structuredClone(original.context) as Record<string, unknown>;
  const candidateMeta = structuredClone(candidate.context) as Record<string, unknown>;
  const subset = (key: 'evidence' | 'sourceIndependentSpans' | 'sourceDependencySpans' | 'sourceMapSpans'): boolean => {
    const available = (originalMeta[key] as unknown[] | undefined) ?? [];
    const selected = (candidateMeta[key] as unknown[] | undefined) ?? [];
    return selected.every(value => available.some(entry => JSON.stringify(entry) === JSON.stringify(value)));
  };
  if (!subset('evidence') || !subset('sourceIndependentSpans') || !subset('sourceDependencySpans') || !subset('sourceMapSpans')) return false;
  for (const key of ['evidence', 'sourceIndependentSpans', 'sourceDependencySpans', 'sourceMapSpans'] as const) {
    delete originalMeta[key];
    delete candidateMeta[key];
  }
  const originalFrame = originalMeta.frame as { events?: unknown[]; [key: string]: unknown } | undefined;
  const candidateFrame = candidateMeta.frame as { events?: unknown[]; [key: string]: unknown } | undefined;
  if (originalFrame || candidateFrame) {
    if (!originalFrame || !candidateFrame) return false;
    const originalEvents = originalFrame.events ?? [];
    const candidateEvents = candidateFrame.events ?? [];
    if (!candidateEvents.every(value => originalEvents.some(entry => JSON.stringify(entry) === JSON.stringify(value)))) return false;
    originalMeta.frame = { ...originalFrame, events: [] };
    candidateMeta.frame = { ...candidateFrame, events: [] };
  }
  return JSON.stringify(originalMeta) === JSON.stringify(candidateMeta);
}

function toolReceiptRef(entry: ToolCallEntry | null | undefined): string | undefined {
  return entry ? `tool-call:${entry.run}:${entry.seq}` : undefined;
}

export class MainLoop {
  private d: MainLoopDeps;
  private running = false;
  private stopFn: (() => void) | null = null;
  private toolDefs: ToolDef[] = [];
  private batchesHandled = 0;
  private roundsLastBatch = 0;
  /** 跨唤醒批次单调递增的轮序号;每建一份工具 ctx 加一,透传给 ToolCallContext.round */
  private roundSeq = 0;
  private lastUsage: LLMUsage | null = null;
  /** 主session的观察句柄(tracker未接线时null) */
  private mainTrack: SessionHandle | null = null;
  /** 截断是单实例事务；手动触发和阈值检查并发时复用同一个Promise。 */
  private truncatePromise: Promise<void> | null = null;
  /** 截断与前缀重载共用的维护串行链，避免两个 session.reset 互相覆盖。 */
  private maintenanceChain: Promise<void> = Promise.resolve();
  private prefixReloadPromise: Promise<void> | null = null;
  private clearSessionPromise: Promise<void> | null = null;
  /** 在一轮处理中请求的前缀重载与清空，等自然回合边界再释放。 */
  private releaseAtBoundary: Array<() => void> = [];
  /** 当前正在处理一个事件批；手动交接必须等到该批自然结束，不能重置半轮session。 */
  private processingBatch = false;
  private handoffRequested = false;
  private lastHandoffOutcome: ContextHandoffOutcome | null = null;
  /** 上一批以计数触发的强制交接结束时的 hardTokens；之后一次计数检查看到计数在上限内即清空。 */
  private forcedHandoffHard: number | null = null;
  /**
   * 按计数强制交接后，其间没有一批回到上限内、计数又越过的 hardTokens。上限仍是这个值时
   * 不再按计数收束或强制交接；计数检查看到计数回到上限内，或上限改变后恢复。
   */
  private hardLimitUnreachable: number | null = null;
  /** onDelivery 执行期间（含其 Promise 完成前），injectInternal 的即时项加入当前批，不经过总线。 */
  private deliveryCollector: EventEnvelope[] | null = null;
  /** Complete dependencies of the delivered events, inherited by synchronous onDelivery text. */
  private deliveryDependencies: SourceExposureRef[] | null = null;
  private readonly dependencyProofs = new Map<string, {
    digest: string;
    persistedSources: readonly SourceExposureRef[];
    currentSources: readonly SourceExposureRef[];
  }>();
  private handoffInjectionsTrusted = false;
  /** 已投递但前面仍有外部缺口的游标；水位只越过连续前缀。 */
  private readonly deliveredCursors = new Set<number>();
  /**
   * 已由候选处理函数处理的原始归档位置，包含选中及丢弃项。
   * 未处理的归档项阻止水位越过；该集合不持久化，重启时根据已生成事件的来源引用恢复。
   */
  private readonly settledArchives = new Set<number>();
  /**
   * 窗口内的 LLM 失败时刻，单位为毫秒。保存在 state.data.llmStall，
   * 跨重启保留；恢复时通知 Persona，World 可按时间窗口查询。
   */
  private get stallAt(): number[] { return this.d.state.data.llmStall.at; }
  /** 当前这串连续失败的第一次发生时刻;0 = 此刻没在失败串里 */
  private get stallSince(): number { return this.d.state.data.llmStall.since; }
  private set stallSince(at: number) { this.d.state.data.llmStall.since = at; }
  /** 当前连续失败是否已告警；恢复后解除，同一串不重复告警。 */
  private stallAlarmActive = false;
  /** run() 启动水位巡查，stop() 取消。 */
  private watermarkAudit: ReturnType<typeof setInterval> | null = null;
  /**
   * 已报告停滞的水位，-1 表示未报告。水位推进后重置；
   * 同一水位按 WATERMARK_RESTATE_MS 间隔再次报告。
   */
  private watermarkStallAt = -1;
  /** 当前这次停滞的首报时刻(退避重报的基准) */
  private watermarkStallSince = 0;
  /** 首报时的积压量，后续报告据此计算增长量。 */
  private watermarkStallBehind = 0;
  /** 同一次停滞已报次数(首报计 1) */
  private watermarkStallReports = 0;
  /**
   * 最近成功请求的输入与输出 token 总数，覆盖前 records 条（含响应）。
   * 新增条目使用本地估算，下次成功后更新计数；上下文整体重写后失效。
   */
  private anchor: { records: number; tokens: number; reasoningTokens: number } | null = null;
  /** 当前 system 前缀和工具表采用的可见 World 集合。 */
  private appliedVisibleWorlds: Set<string> | null = null;
  /** 当前前缀中各可见 World 的工具签名，用于检测工具表漂移。 */
  private appliedWorldTools = new Map<string, string>();
  /**
   * 当前轮，从模型请求到工具全部返回。model 阶段可被 preempt 取消(尚未外化时)或被 interrupt
   * 取消；tools 阶段只有 interrupt 生效，停止 interruptible 工具并跳过尚未开始的调用。
   */
  private currentRound: Flight | null = null;
  /** preempt 或 interrupt 到达时没有可取消的轮：下一次模型请求前先接收已就绪的事件。 */
  private takeReadyBeforeRequest = false;
  /** 每次 stop 都使此前捕获的异步 continuation 永久失效。 */
  private generation = 0;
  private stopped = false;
  /** 主循环退出或 drain 超时后封住持久化出口，迟到的 provider/tool promise 只能在内存中结束。 */
  private sealed = false;
  /** 已落库、但尚未配齐结果的当前 assistant 工具调用。 */
  private pendingToolCalls = new Set<string>();
  /** 当前进程的 generation 来源账本；逐 session 有界。 */
  private readonly generationEvidenceBySession = new Map<string, Map<string, GenerationEvidenceEnvelope>>();
  private readonly admittedWorldOutcomes = new WeakMap<ToolOutcome, string>();
  private readonly coreGeneratedOutcomes = new WeakSet<ToolOutcome>();
  /** Legacy reasoning excluded from request construction; the persisted records are untouched. */
  private readonly legacyReasoningQuarantined = new Set<string>();
  /** Terminal incomplete tail excluded from request construction; the persisted records are untouched. */
  private readonly incompleteTailOmitted = new Set<string>();
  /**
   * Completed assistant outputs recovered from their persisted generation proofs.
   * Kept separately from the bounded live map so a restart does not evict history.
   */
  private readonly recoveredGenerationEvidenceBySession = new Map<string, Map<string, GenerationEvidenceEnvelope>>();
  /** stop() 提前结束重试等待，由 active() 决定退出。 */
  private backoffWake: (() => void) | null = null;
  /** 关机或循环换代时取消全部工具；interruptible 工具另外合并当前轮的 interrupt 信号。 */
  private readonly shutdown = new AbortController();
  private readonly generationScope: SessionGenerationScope;
  private phase: RunPhase;
  /** 执行中的工具调用,键为每次调用的登记凭据,按开始顺序。 */
  private readonly runningTools = new Map<object, string>();
  private readonly phaseListeners: Array<(phase: RunPhase) => void> = [];

  constructor(deps: MainLoopDeps) {
    this.d = deps;
    this.generationScope = deps.generation ?? new SessionGenerationScope(deps.decl.id, deps.decl.id);
    this.generationScope.onInvalidate(lease => this.cancelGeneration(lease));
    this.phase = { state: 'idle', running: [], enteredAt: nowIso(deps.cfg.timezone) };
    deps.session.onReset(() => {
      this.anchor = null;
      this.recoveredGenerationEvidenceBySession.clear();
    });
  }

  private recordGenerationEvidence(envelope: GenerationEvidenceEnvelope): void {
    let entries = this.generationEvidenceBySession.get(envelope.sessionId);
    if (!entries) entries = new Map();
    entries.delete(envelope.id);
    entries.set(envelope.id, structuredClone(envelope));
    while (entries.size > 200) entries.delete(entries.keys().next().value as string);
    this.generationEvidenceBySession.delete(envelope.sessionId);
    this.generationEvidenceBySession.set(envelope.sessionId, entries);
    while (this.generationEvidenceBySession.size > 64) {
      this.generationEvidenceBySession.delete(this.generationEvidenceBySession.keys().next().value as string);
    }
    this.d.recordGenerationEvidence?.(envelope);
  }

  private generationEvidence(sessionId: string): GenerationEvidenceEnvelope[] {
    return this.generationEvidenceReadonly(sessionId).map(envelope => structuredClone(envelope));
  }

  /** Internal read-only view for evidence inspection without cloning megabyte envelopes every round. */
  private generationEvidenceReadonly(sessionId: string): readonly GenerationEvidenceEnvelope[] {
    const recovered = this.recoveredGenerationEvidenceBySession.get(sessionId);
    const live = this.generationEvidenceBySession.get(sessionId);
    if (!recovered?.size && !live?.size) return [];
    if (!recovered?.size) return [...live!.values()];
    if (!live?.size) return [...recovered.values()];
    const merged = new Map<string, GenerationEvidenceEnvelope>();
    for (const [id, envelope] of recovered) merged.set(id, envelope);
    // A live envelope always wins over the recovered proof for the same response.
    for (const [id, envelope] of live) merged.set(id, envelope);
    return [...merged.values()];
  }

  /** Rebuild generation coverage from proofs written next to completed assistant items. */
  private async recoverGenerationEvidenceProofs(records: readonly ContextRecord[]): Promise<void> {
    this.recoveredGenerationEvidenceBySession.clear();
    const bySession = new Map<string, Map<string, GenerationEvidenceProof>>();
    for (const record of records) {
      const proof = record.context.generationEvidenceProof;
      if (!proof || !proofCoversRecord(proof, record)) continue;
      let entries = bySession.get(proof.sessionId);
      if (!entries) {
        entries = new Map();
        bySession.set(proof.sessionId, entries);
      }
      const existing = entries.get(proof.id);
      if (existing && !sameGenerationProof(existing, proof)) {
        // Conflicting proofs for one response cannot authorize either version.
        entries.delete(proof.id);
        continue;
      }
      if (!existing) entries.set(proof.id, structuredClone(proof));
    }
    for (const [sessionId, proofs] of bySession) {
      if (proofs.size === 0) continue;
      const envelopes = new Map<string, GenerationEvidenceEnvelope>();
      for (const [id, proof] of proofs) {
        let exposedSources = structuredClone(proof.exposedSources);
        if (exposedSources.length > 0) {
          try {
            const current = await this.d.persona.revalidateGenerationProofSources?.(exposedSources);
            if (current) exposedSources = structuredClone([...current]);
          } catch {
            // Keep the persisted refs; validateEvidenceForRequest will fail closed if they are stale.
          }
        }
        envelopes.set(id, {
          id,
          sessionId,
          sessionGenerationToken: '',
          providerGenerationId: proof.providerGenerationId,
          providerAttemptId: proof.providerAttemptId,
          responseId: proof.responseId,
          responseJoinState: 'matched',
          requestState: 'sent',
          exposedSources,
          mappingState: 'complete',
          actualEvidenceUsed: 'unknown',
          outputToolCalls: structuredClone(proof.outputToolCalls),
          outputMessageDigests: structuredClone(proof.outputMessageDigests),
          ...(proof.outputReasoning !== undefined ? { outputReasoning: structuredClone(proof.outputReasoning) } : {}),
          items: [],
          serializedBodyDigest: proof.serializedBodyDigest,
        });
      }
      this.recoveredGenerationEvidenceBySession.set(sessionId, envelopes);
    }
  }

  /**
   * Persist only what a fresh process needs to re-prove a completed assistant output:
   * response identity, source exposure, output digests and a consistency digest.
   * The model text itself stays in the session item, not in this proof.
   */
  private generationEvidenceProof(envelope: GenerationEvidenceEnvelope): GenerationEvidenceProof | null {
    if (!envelope.responseId || envelope.requestState !== 'sent'
      || envelope.responseJoinState !== 'matched' || envelope.mappingState !== 'complete') return null;
    const proof: Omit<GenerationEvidenceProof, 'proofDigest'> = {
      version: 1,
      id: envelope.id,
      sessionId: envelope.sessionId,
      providerGenerationId: envelope.providerGenerationId,
      providerAttemptId: envelope.providerAttemptId,
      responseId: envelope.responseId,
      requestState: 'sent',
      responseJoinState: 'matched',
      mappingState: 'complete',
      actualEvidenceUsed: 'unknown',
      exposedSources: structuredClone(envelope.exposedSources),
      outputMessageDigests: structuredClone(envelope.outputMessageDigests ?? []),
      outputToolCalls: structuredClone(envelope.outputToolCalls),
      outputReasoning: structuredClone(envelope.outputReasoning ?? []),
      serializedBodyDigest: envelope.serializedBodyDigest,
    };
    return { ...proof, proofDigest: generationProofDigest(proof) };
  }

  /** WebUI 订阅 RunPhase 变化;与 World.onRunPhase 同时、同步调用。 */
  onRunPhase(listener: (phase: RunPhase) => void): void {
    this.phaseListeners.push(listener);
  }

  /** state、round 或 retryAt 不变时不通知,enteredAt 保持进入时的时刻。 */
  private enterPhase(state: RunPhase['state'], detail: { round?: number; retryAt?: string } = {}): void {
    const cur = this.phase;
    if (cur.state === state && cur.round === detail.round && cur.retryAt === detail.retryAt) return;
    this.phase = {
      state,
      ...(detail.round !== undefined ? { round: detail.round } : {}),
      running: [...this.runningTools.values()],
      ...(detail.retryAt !== undefined ? { retryAt: detail.retryAt } : {}),
      enteredAt: nowIso(this.d.cfg.timezone),
    };
    this.emitPhase();
  }

  /** 登记一次开始执行的工具调用,返回它结束时调用的函数。 */
  private readonly toolStarted = (name: string): (() => void) => {
    const token = {};
    this.runningTools.set(token, name);
    this.phase = { ...this.phase, running: [...this.runningTools.values()] };
    this.emitPhase();
    return () => {
      if (!this.runningTools.delete(token)) return;
      this.phase = { ...this.phase, running: [...this.runningTools.values()] };
      this.emitPhase();
    };
  };

  private emitPhase(): void {
    if (!this.activeNow()) return;
    const { phase } = this;
    for (const world of this.d.worlds.visible()) {
      if (!world.onRunPhase) continue;
      try {
        world.onRunPhase(phase);
      } catch (e) {
        this.d.log.warn('World 运行阶段钩子异常', { id: world.id, err: e });
      }
    }
    for (const listener of this.phaseListeners) {
      try {
        listener(phase);
      } catch (e) {
        this.d.log.warn('运行阶段订阅异常', { err: e });
      }
    }
  }

  private active(generation: number): boolean {
    return !this.stopped && !this.sealed && this.generation === generation;
  }

  private activeNow(): boolean {
    return this.active(this.generation);
  }

  /** preempt:取消尚未输出的当前模型调用；无可取消调用时返回 false。 */
  abortCurrentRound(): boolean {
    if (!this.activeNow()) return false;
    const round = this.currentRound;
    if (round?.phase === 'model' && !round.externalized) {
      round.abortReason = 'preempt';
      round.controller.abort(new Error(ABORT_PREEMPTED));
      return true;
    }
    if (this.processingBatch) this.takeReadyBeforeRequest = true;
    return false;
  }

  /**
   * interrupt:取消当前模型调用(已外化的输出保留)，或停止执行中的 interruptible 工具并跳过
   * 本轮尚未开始的调用。没有进行中的轮时返回 false。
   */
  interruptCurrentRound(): boolean {
    if (!this.activeNow()) return false;
    const round = this.currentRound;
    if (round?.phase === 'model') {
      round.abortReason = round.externalized ? 'interrupt' : 'preempt';
      round.interrupted = true;
      round.interrupt.abort(new Error(ABORT_TOOL_INTERRUPTED));
      round.controller.abort(new Error(ABORT_INTERRUPTED));
      return true;
    }
    if (round?.phase === 'tools' && !round.interrupted) {
      round.interrupted = true;
      round.interrupt.abort(new Error(ABORT_TOOL_INTERRUPTED));
      return true;
    }
    if (this.processingBatch) this.takeReadyBeforeRequest = true;
    return false;
  }

  private cancelGeneration(lease: GenerationLease): void {
    const round = this.currentRound;
    if (round?.generationToken === lease.token) {
      round.abortReason = 'generation';
      round.interrupted = true;
      if (!round.controller.signal.aborted) round.controller.abort(new Error(ABORT_GENERATION_INVALIDATED));
      if (round.phase === 'model') this.tapAbort(round.tap, ABORT_GENERATION_INVALIDATED);
    }
    for (const callId of this.pendingToolCalls) {
      this.d.session.append(functionResult(callId, GENERATION_INVALIDATED, {
        sourceIndependentSpans: [{
          start: 0,
          end: GENERATION_INVALIDATED.length,
          digest: digestText(GENERATION_INVALIDATED),
          origin: 'core-generated',
        }],
      }));
    }
    this.pendingToolCalls.clear();
  }

  /**
   * 工具 schema 与 handler 来自 session 声明；此处去重、稳定排序并按名称过滤隐藏 World 工具。
   * World 之间、与 Persona 声明的自有工具及保留帧重名时，装配层拒绝挂载。
   * Persona 未声明自有工具名时，此处保留先注册项并告警。
   */
  private assembleTools(hiddenToolNames: Set<string>): void {
    const { decl, log } = this.d;
    const defs: ToolDef[] = [];
    const seen = new Set<string>();
    for (const def of decl.tools()) {
      if (RESERVED_FRAME_NAMES.has(def.name)) {
        // 保留帧名称不能注册为工具，同名模型调用会被丢弃。
        log.warn(`工具名与保留帧撞名,拒绝注册: ${def.name}`);
        continue;
      }
      if (hiddenToolNames.has(def.name)) continue;
      if (seen.has(def.name)) {
        log.warn(`工具重名,跳过后者: ${def.name}`);
        continue;
      }
      if (def.tags.length === 0 && !this.warnedUntagged.has(def.name)) {
        this.warnedUntagged.add(def.name);
        log.warn(`工具未分类(tags为空,不参与任何tag过滤): ${def.name}`);
      }
      let accepted = def;
      if (this.d.requireCompleteEvidence) {
        try { accepted = { ...def, parameters: structuredClone(def.parameters) }; }
        catch { continue; }
        if (!trustedToolSchema(accepted, this.d.trustedToolSchemaDigests ?? [])) continue;
      }
      seen.add(accepted.name);
      defs.push(accepted);
    }
    this.toolDefs = defs;
  }

  /** 空 tags 只报告一次。 */
  private readonly warnedUntagged = new Set<string>();

  /** 按当前可见性重建工具表并记录所用 World 集合；重启恢复前缀时也执行。 */
  private bindWorlds(): World[] {
    const { worlds } = this.d;
    const visible = worlds.visible();
    const visibleIds = new Set(visible.map((m) => m.id));
    const hiddenToolNames = new Set(
      worlds
        .all()
        .filter((m) => !visibleIds.has(m.id))
        .flatMap((m) => m.tools().map((t) => t.name)),
    );
    this.assembleTools(hiddenToolNames);
    this.appliedVisibleWorlds = visibleIds;
    this.appliedWorldTools = new Map(visible.map((m) => [m.id, toolSignature(m)]));
    return visible;
  }

  /**
   * 组装 system 前缀,并在同一时刻换成匹配的工具表。两者同属请求缓存前缀,
   * 必须同步更新。
   */
  private async buildSystem(): Promise<ContextRecord> {
    const { persona, cfg, dirs } = this.d;
    const segments = await assembleSystemSegments({
      persona,
      worlds: this.bindWorlds(),
      now: new Date(),
      timezone: cfg.timezone,
      dirs,
      worldPromptTrust: this.d.worldPromptTrust,
    });
    const content: string[] = [];
    const sourceMapSpans: SourceMapSpan[] = [];
    let offset = 0;
    for (const segment of segments) {
      content.push(segment.text);
      sourceMapSpans.push(...completePrefixSourceMap(segment)
        .map(span => ({ ...span, start: span.start + offset, end: span.end + offset })));
      offset += segment.text.length;
    }
    return message('system', content.join(''), { ...(sourceMapSpans.length ? { sourceMapSpans } : {}) });
  }

  /**
   * Request construction view: legacy reasoning without a trustworthy proof is quarantined,
   * and only a terminal incomplete assistant/reasoning tail with no tool or user successor is omitted.
   * The persisted session records are never modified.
   */
  private requestRecordView(): ContextRecord[] {
    const records = this.d.session.records;
    const proofs = new Map<string, GenerationEvidenceProof>();
    for (const record of records) {
      const proof = record.context.generationEvidenceProof;
      const responseId = record.context.responseId;
      if (proof && responseId && !proofs.has(responseId)) proofs.set(responseId, proof);
    }
    const kept: ContextRecord[] = [];
    const newlyQuarantined: string[] = [];
    for (const record of records) {
      if (this.isLegacyReasoning(record, proofs)) {
        const id = record.item.id ?? `${record.context.responseId ?? 'unknown'}:reasoning`;
        if (!this.legacyReasoningQuarantined.has(id)) {
          this.legacyReasoningQuarantined.add(id);
          newlyQuarantined.push(id);
        }
        continue;
      }
      kept.push(record);
    }
    if (newlyQuarantined.length) {
      this.d.log.warn('legacy reasoning quarantined from request', {
        count: newlyQuarantined.length, itemIds: newlyQuarantined,
      });
    }
    return this.trimTerminalIncompleteTail(kept);
  }

  /**
   * A reasoning item is legacy only when its response proves that the item predates reasoning
   * coverage: either no evidence id at all, or an old proof with no `outputReasoning` field.
   * A post-Fix-A item whose proof is missing or malformed is not legacy and remains fail-closed.
   */
  private isLegacyReasoning(record: ContextRecord, proofs: ReadonlyMap<string, GenerationEvidenceProof>): boolean {
    if (record.item.type !== 'reasoning' || record.context.generationEvidenceProof) return false;
    const texts = reasoningTexts(record.item);
    if (!texts.summary && !texts.content && !record.item.encrypted_content) return false;
    const proof = record.context.responseId ? proofs.get(record.context.responseId) : undefined;
    if (record.context.generationEvidenceId) return !!proof && proof.outputReasoning === undefined;
    return !proof || proof.outputReasoning === undefined;
  }

  /**
   * Omit only the last model response when it is an incomplete assistant/reasoning run.
   * Later user turns are kept; any later assistant, tool call or tool receipt makes it non-terminal.
   */
  private trimTerminalIncompleteTail(records: ContextRecord[]): ContextRecord[] {
    if (records.length === 0) return records;
    let lastModel = -1;
    for (let index = records.length - 1; index >= 0; index--) {
      const item = records[index].item;
      if (item.type === 'reasoning' || (item.type === 'message' && item.role === 'assistant')) {
        lastModel = index;
        break;
      }
    }
    if (lastModel < 0 || records[lastModel].context.responseStatus !== 'incomplete') return records;
    const responseId = records[lastModel].context.responseId;
    if (!responseId) return records;
    const after = records.slice(lastModel + 1);
    const laterFrames = new Set<string>();
    for (const record of after) {
      const item = record.item;
      if (item.type === 'message' && (item.role === 'user' || item.role === 'system')) continue;
      if (item.type === 'function_call' && item.name === 'external_event_frame' && item.arguments === '{}') {
        laterFrames.add(item.call_id);
        continue;
      }
      if (item.type === 'function_call_output' && laterFrames.has(item.call_id)) continue;
      return records;
    }
    let start = lastModel;
    while (start > 0 && records[start - 1].context.responseStatus === 'incomplete'
      && records[start - 1].context.responseId === responseId) start--;
    const tail = records.slice(start, lastModel + 1);
    const trimmable = tail.every(record => record.item.type === 'reasoning'
      || (record.item.type === 'message' && record.item.role === 'assistant'));
    if (!trimmable) return records;
    const newlyOmitted: string[] = [];
    for (const record of tail) {
      const id = record.item.id ?? `${responseId}:incomplete`;
      if (!this.incompleteTailOmitted.has(id)) {
        this.incompleteTailOmitted.add(id);
        newlyOmitted.push(id);
      }
    }
    if (newlyOmitted.length) {
      this.d.log.warn('terminal incomplete assistant tail omitted from request', {
        responseId, count: newlyOmitted.length, itemIds: newlyOmitted,
      });
    }
    return [...records.slice(0, start), ...after];
  }

  /** Read-only audit of records excluded from request construction. */
  requestContextAudit(): { legacyReasoningItemIds: string[]; incompleteTailItemIds: string[] } {
    return {
      legacyReasoningItemIds: [...this.legacyReasoningQuarantined],
      incompleteTailItemIds: [...this.incompleteTailOmitted],
    };
  }

  /**
   * 在持久上下文的 system 消息后插入合成开头，生成请求与快照使用的副本。
   * 继承快照的 fork 保留相同的请求前缀；开头为空时仅复制原上下文。
   */
  outboundMessages(): ContextRecord[] {
    const msgs = this.requestRecordView();
    const head = this.sessionHead();
    if (head.length === 0) return [...msgs];
    let at = 0;
    while (at < msgs.length && hasRole(msgs[at], 'system')) at++;
    return [...msgs.slice(0, at), ...head, ...msgs.slice(at)];
  }

  /**
   * Persona 的合成开头,每次现取:system 与 developer 项丢弃,工具配对补齐,全部带不落盘标记。
   * Persona 没提供或抛错时为空。
   */
  sessionHead(): ContextRecord[] {
    const { persona, log } = this.d;
    let items: Item[];
    try {
      items = persona.sessionHead?.() ?? [];
    } catch (e) {
      log.warn('sessionHead 读取失败,本次不注入', { err: e });
      return [];
    }
    const kept = items.filter((item) => !(item.type === 'message' && (item.role === 'system' || item.role === 'developer')));
    if (kept.length !== items.length) log.warn('sessionHead 里的 system/developer 项已丢弃', { dropped: items.length - kept.length });
    return fixPairing(kept.map((item) => record(item, { head: true })))
      .map((entry) => (entry.context.head ? entry : { ...entry, context: { ...entry.context, head: true as const } }));
  }

  /**
   * 比较当前 World 可见性及工具名称与构建前缀时的记录，供 WebUI 提示重载。
   * 工具名可同步读取，因此用它检测 World 功能变化，不直接读取异步环境模板。
   */
  modulePrefixDrift(): string[] {
    const applied = this.appliedVisibleWorlds;
    if (!applied) return [];
    const visible = new Map(this.d.worlds.visible().map((m) => [m.id, m]));
    return this.d.worlds
      .all()
      .map((m) => m.id)
      .filter((id) => {
        const mod = visible.get(id);
        if (applied.has(id) !== !!mod) return true;
        return !!mod && this.appliedWorldTools.get(id) !== toolSignature(mod);
      });
  }

  /**
   * 前缀重载失败时 session 仍保留旧的 system 前缀。若其中的 Experience 派生来源已撤销，
   * 该前缀在序列化前就不可再交给 Provider；此处在请求构造前验证，避免生成任何新的
   * preflight 正文。无法读取或验证来源时同样按失效处理。
   */
  private systemPrefixSourcesStale(): boolean {
    const records = this.d.session.records.filter((record) => hasRole(record, 'system'));
    if (records.length === 0) return false;
    let inspection: ReturnType<typeof inspectContextEvidence>;
    try {
      inspection = inspectContextEvidence(records, {
        verifyDependency: (span, text) => this.resolveSourceDependency(span, text),
        canonicalizeSource: (source) => this.d.persona.canonicalizeEvidenceSource?.(source) ?? null,
      });
    } catch {
      return true;
    }
    if (inspection.exposedSources.length === 0) return false;
    try {
      return this.d.persona.validateEvidenceForRequest?.(inspection.exposedSources, inspection) !== true;
    } catch {
      return true;
    }
  }

  private recordReadyRequest(
    info: { generationId: string; attemptId: string; request: Request; body: unknown },
    context: readonly ContextRecord[],
    sessionId: string,
    generationToken: string,
    sentRequests: GenerationEvidenceEnvelope[],
    active: () => boolean,
  ): boolean {
    const inspection = inspectRequestEvidence(info.request, context, info.body, this.generationEvidenceReadonly(sessionId),
      (span, text) => this.resolveSourceDependency(span, text),
      this.d.requireCompleteEvidence ? this.d.trustedToolSchemaDigests ?? [] : undefined, sessionId,
      (source) => this.d.persona.canonicalizeEvidenceSource?.(source) ?? null);
    let sourceCurrent = true;
    try {
      if (inspection.exposedSources.length) {
        sourceCurrent = this.d.persona.validateEvidenceForRequest?.(inspection.exposedSources, inspection)
          ?? !this.d.requireCompleteEvidence;
      } else if (inspection.mappingState !== 'complete') {
        this.d.persona.validateEvidenceForRequest?.(inspection.exposedSources, inspection);
      }
    } catch {
      sourceCurrent = false;
    }
    const generationCurrent = active() && this.generationScope.isCurrent(generationToken);
    const mappingAllowed = inspection.mappingState !== 'unverified' && inspection.mappingState !== 'ambiguous'
      && inspection.mappingState !== 'stale' && (!this.d.requireCompleteEvidence || inspection.mappingState === 'complete');
    const requestBlockReason = !generationCurrent ? 'generation-invalidated' as const
      : !sourceCurrent ? 'source-invalid' as const : !mappingAllowed ? 'mapping-incomplete' as const : undefined;
    const allowed = requestBlockReason === undefined;
    const staleItems = inspection.items.map(item => ({
      ...item,
      disposition: 'unknown-derived-incomplete' as const,
      mappingState: requestBlockReason === 'mapping-incomplete' ? item.mappingState : 'stale' as const,
      exposedSources: [],
      spans: item.spans.map(span => ({ ...span,
        mappingState: requestBlockReason === 'mapping-incomplete' ? span.mappingState : 'stale' as const,
        exposedSources: [], serializedRanges: [] })),
    }));
    const envelope: GenerationEvidenceEnvelope = {
      id: crypto.randomUUID(),
      sessionId,
      sessionGenerationToken: generationToken,
      providerGenerationId: info.generationId,
      providerAttemptId: info.attemptId,
      responseId: null,
      responseJoinState: 'pending',
      requestState: allowed ? 'sent' : 'unobserved',
      ...(requestBlockReason ? { requestBlockReason } : {}),
      exposedSources: allowed ? inspection.exposedSources : [],
      mappingState: allowed || requestBlockReason === 'mapping-incomplete' ? inspection.mappingState : combineEvidenceStates(inspection.mappingState, 'stale'),
      actualEvidenceUsed: 'unknown',
      outputToolCalls: [],
      items: allowed ? inspection.items : staleItems,
      serializedBodyDigest: inspection.serializedBodyDigest ?? digestText(JSON.stringify(info.body ?? null)),
    };
    this.recordGenerationEvidence(envelope);
    if (!allowed) {
      const first = inspection.items.find(item => item.mappingState !== 'complete');
      const firstSpan = first?.spans.find(span => span.mappingState !== 'complete');
      this.d.log.warn('请求被证据闸门阻断', {
        reason: requestBlockReason,
        mappingState: inspection.mappingState,
        sourceCurrent,
        itemId: first?.itemId ?? '',
        itemState: first?.mappingState ?? '',
        span: firstSpan ? { start: firstSpan.start, end: firstSpan.end, origin: firstSpan.origin, state: firstSpan.mappingState } : null,
      });
      return false;
    }
    sentRequests.push(envelope);
    setAnchors({ providerGenerationId: info.generationId, providerAttemptId: info.attemptId, resp: undefined });
    return true;
  }

  private linkSentAttempts(sent: GenerationEvidenceEnvelope[], attempts: readonly import('./generation.ts').ProviderAttempt[]): void {
    for (const envelope of sent) {
      if (!envelope.providerAttemptId) {
        envelope.responseJoinState = 'missing';
        envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'missing');
        continue;
      }
      if (sent.filter(entry => entry.providerAttemptId === envelope.providerAttemptId).length > 1) {
        envelope.responseJoinState = 'ambiguous';
        envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'ambiguous');
        this.recordGenerationEvidence(envelope);
        continue;
      }
      const attemptJoin = joinAttemptId(envelope.providerAttemptId, attempts);
      if (attemptJoin.status !== 'matched') {
        envelope.responseJoinState = attemptJoin.status;
        envelope.mappingState = combineEvidenceStates(envelope.mappingState, attemptJoin.status);
      } else {
        envelope.providerGenerationId = attemptJoin.attempt.generationId;
        envelope.responseId = attemptJoin.attempt.responseId;
        envelope.responseJoinState = attemptJoin.attempt.responseId
          ? joinResponseAttempt(attemptJoin.attempt.responseId, attempts).status
          : 'missing';
        if (envelope.responseJoinState === 'missing' || envelope.responseJoinState === 'ambiguous') {
          envelope.mappingState = combineEvidenceStates(envelope.mappingState, envelope.responseJoinState);
        }
      }
      this.recordGenerationEvidence(envelope);
    }
  }

  private responseEvidence(
    responseId: string,
    attempts: readonly import('./generation.ts').ProviderAttempt[],
    toolCalls: readonly { toolCallId: string; outputDigest: string }[],
    sent: GenerationEvidenceEnvelope[],
    sessionId: string,
    generationToken: string,
  ): GenerationEvidenceEnvelope {
    this.linkSentAttempts(sent, attempts);
    const responseJoin = joinResponseAttempt(responseId, attempts);
    if (responseJoin.status === 'matched') {
      const matches = sent.filter(envelope => envelope.providerAttemptId === responseJoin.attempt.id);
      const attemptIdJoin = joinAttemptId(responseJoin.attempt.id, attempts);
      if (matches.length === 1 && attemptIdJoin.status === 'matched') {
        const envelope = matches[0];
        envelope.responseId = responseId;
        envelope.providerGenerationId = responseJoin.attempt.generationId;
        envelope.responseJoinState = 'matched';
        envelope.outputToolCalls = responseToolOutputs(toolCalls, responseId);
        if (envelope.outputToolCalls.some(output => output.joinState !== 'matched')) {
          envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'ambiguous');
        }
        this.recordGenerationEvidence(envelope);
        return envelope;
      }
      const envelope: GenerationEvidenceEnvelope = {
        id: crypto.randomUUID(), sessionId, sessionGenerationToken: generationToken,
        providerGenerationId: attemptIdJoin.status === 'matched' ? responseJoin.attempt.generationId : null,
        providerAttemptId: attemptIdJoin.status === 'matched' ? responseJoin.attempt.id : null,
        responseId, responseJoinState: attemptIdJoin.status === 'matched' ? 'matched' : 'ambiguous',
        requestState: 'unobserved', exposedSources: [],
        mappingState: attemptIdJoin.status === 'matched' ? 'missing' : 'ambiguous',
        actualEvidenceUsed: 'unknown',
        outputToolCalls: toolCalls.map(output => ({ ...output, responseId, joinState: attemptIdJoin.status === 'matched' ? 'matched' : 'ambiguous' })),
        items: [], serializedBodyDigest: '',
      };
      this.recordGenerationEvidence(envelope);
      return envelope;
    }
    const envelope: GenerationEvidenceEnvelope = {
      id: crypto.randomUUID(), sessionId, sessionGenerationToken: generationToken,
      providerGenerationId: null, providerAttemptId: null, responseId,
      responseJoinState: responseJoin.status, requestState: 'unobserved', exposedSources: [],
      mappingState: combineEvidenceStates('missing', responseJoin.status === 'ambiguous' ? 'ambiguous' : 'missing'),
      actualEvidenceUsed: 'unknown',
      outputToolCalls: toolCalls.map(output => ({ ...output, responseId, joinState: responseJoin.status })),
      items: [], serializedBodyDigest: '',
    };
    this.recordGenerationEvidence(envelope);
    return envelope;
  }

  /** 工具回执落库:附件内部化,每份的文本形态接在正文后。 */
  private toolResult(callId: string, out: ToolOutcome, generationEvidenceId?: string, toolName = '', coreGenerated = false): ContextRecord {
    const blobs = this.d.blobs.intern(out.blobs);
    const anchors = currentAnchors();
    const admittedDigest = this.admittedWorldOutcomes.get(out);
    this.admittedWorldOutcomes.delete(out);
    const worldOutcomeAdmitted = !!admittedDigest && admittedDigest === digestText(out.text);
    const coreOutcome = coreGenerated || this.coreGeneratedOutcomes.has(out);
    this.coreGeneratedOutcomes.delete(out);
    // The stored text carries one line per attachment, written by the Core itself. An admitted
    // receipt spans that whole stored text; otherwise the attachment lines would be an unexplained
    // gap and the next request would be blocked for text the Core just rendered.
    const stored = withBlobLines(out.text, blobs);
    const sourceMapSpans: SourceMapSpan[] | undefined = (coreOutcome || worldOutcomeAdmitted) && stored
      ? [{ start: 0, end: stored.length, digest: digestText(stored), origin: 'core-generated' }]
      : verifyToolTextOrigins(toolName, out.text, out.sourceMapSpans,
        this.d.toolOwner?.(toolName) ? undefined : this.d.toolTextTrust);
    return functionResult(callId, stored, {
      ...(blobs ? { blobs } : {}),
      ...(out.evidence?.length ? { evidence: out.evidence } : {}),
      ...(sourceMapSpans?.length ? { sourceMapSpans: structuredClone(sourceMapSpans) } : {}),
      ...(out.receiptRef ? { toolReceiptRef: out.receiptRef } : {}),
      toolCallId: callId,
      ...(anchors.resp ? { toolResponseId: anchors.resp } : {}),
      ...(generationEvidenceId ? { generationEvidenceId } : {}),
    });
  }

  private noteToolReceipt(envelope: GenerationEvidenceEnvelope | null, callId: string, receiptRef?: string): void {
    if (!envelope || !receiptRef || envelope.responseJoinState !== 'matched') return;
    const matches = envelope.outputToolCalls.filter(output => output.toolCallId === callId && output.responseId === envelope.responseId && output.joinState === 'matched');
    if (matches.length !== 1) return;
    matches[0].receiptRef = receiptRef;
    this.recordGenerationEvidence(envelope);
  }

  /** 一轮结束时先通知 Persona，再通知可见 World。 */
  private finishTurn(): void {
    if (!this.activeNow()) return;
    const { persona, worlds, log } = this.d;
    try {
      persona.onTurnEnded?.();
    } catch (e) {
      log.warn('onTurnEnded钩子异常', { err: e });
    }
    for (const m of worlds.visible()) {
      try {
        m.onTurnEnded?.();
      } catch (e) {
        log.warn('World 回合收束钩子异常', { id: m.id, err: e });
      }
    }
  }

  /** 外部正文落在上下文的哪个区(声明里没写=工具回执区)。 */
  private eventDelivery(): 'tool' | 'user' {
    return this.d.decl.eventDelivery ?? 'tool';
  }

  /**
   * 将一批事件写入主 session。即时事件在前，候选生成内容与延迟渲染内容在后。
   * 候选按 source、origin 和处理函数分组，再按来源项在批次中的顺序生成正文。
   * 正文归档后调用并等待 onDelivery；钩子完成前注入的内部项追加到内部行末尾、外部正文之前。
   * 内部行合成一条 user 消息；外部正文按 eventDelivery 进入合成工具回执或同一条 user 消息。
   * round 是批内轮间投递时的当前轮序号。
   */
  private async deliverBatch(batch: WakeItem[], generation: number, round?: number): Promise<boolean> {
    if (!this.active(generation)) return false;
    this.enterPhase('delivering', { round });
    const { session, persona, store, cfg, log } = this.d;
    const projections = this.prepareCandidateProjections(batch, generation);
    if (!this.active(generation)) return false;
    // 已调用候选处理函数的原始事件均标记已处理，含选中与丢弃项。
    // 尚未交给处理函数的候选继续阻止水位推进。
    for (const item of batch) {
      for (const event of item.candidate?.sourceEvents ?? []) this.settledArchives.add(event.cursor);
    }
    const delivered: EventEnvelope[] = [];
    for (const item of batch) {
      if (item.event) delivered.push(item.event);
    }
    for (let index = 0; index < batch.length; index++) {
      for (const projection of projections.get(index) ?? []) {
        const projectedEvent = { ...projection.event } as CandidateProjectionEvent & { dependencyOrigin?: unknown; sourceDependencies?: unknown };
        delete projectedEvent.dependencyOrigin;
        delete projectedEvent.sourceDependencies;
        delete (projectedEvent as { sourceMapSpans?: unknown }).sourceMapSpans;
        const evidence = this.admitWorldEvidence(projectedEvent.text, projectedEvent.evidence);
        delete projectedEvent.evidence;
        const safeProjection = { ...projectedEvent, ...(evidence.length ? { evidence } : {}) } as CandidateProjectionEvent;
        delivered.push(store.append({
          ...safeProjection,
          ts: nowIso(cfg.timezone),
          source: projection.source,
          origin: projection.origin,
          contextDelivery: 'deliver',
          meta: {
            ...projection.event.meta,
            sourceCursors: projection.sourceCursors,
          },
        }));
      }
      const deferred = batch[index].deferred;
      if (!deferred) continue;
      const rendered = await this.renderDeferred(deferred, generation);
      if (!this.active(generation)) return false;
      if (rendered === null) continue; // 未生成正文，不归档、不投递。
      const body = typeof rendered === 'string' ? { text: rendered } : rendered;
      const blobs = this.d.blobs.intern(body.blobs);
      const evidence = this.admitWorldEvidence(body.text, body.evidence);
      // A Persona-internal deferred line is Host text. Its exact core-generated span is admitted
      // after a digest check; a World's own claims still go through the World trust path.
      const sourceMapSpans = deferred.origin === 'internal' && deferred.source === 'persona'
        ? this.admitHostSourceMaps(body.text, body.sourceMapSpans)
        : this.admitWorldSourceMaps(body.text, body.sourceMapSpans);
      let independentlyAdmitted = false;
      try { independentlyAdmitted = deferred.admitIndependent?.(rendered) === true; } catch { /* untrusted */ }
      if (independentlyAdmitted && body.text.length) sourceMapSpans.push({
        start: 0, end: body.text.length, digest: digestText(body.text), origin: 'core-generated',
      });
      for (const span of sourceMapSpans) {
        if (span.origin !== 'hindsight-source' || !span.sourceProof || span.exposedSources?.length !== 1) continue;
        const attachment: EvidenceAttachment = { ...span.exposedSources[0]!, segment: {
          start: span.start, end: span.end, digest: span.digest, sourceProof: span.sourceProof,
        } };
        if (!evidence.some(item => JSON.stringify(item) === JSON.stringify(attachment))) evidence.push(attachment);
      }
      delivered.push(store.append({
        type: deferred.type,
        ts: nowIso(cfg.timezone),
        source: deferred.source,
        origin: deferred.origin,
        contextDelivery: 'deliver',
        text: withBlobLines(body.text, blobs),
        ...(blobs ? { blobs } : {}),
        ...(evidence.length ? { evidence: structuredClone(evidence) } : {}),
        ...(sourceMapSpans.length ? { sourceMapSpans: structuredClone(sourceMapSpans) } : {}),
        senderKey: deferred.senderKey,
        meta: deferred.meta,
        tags: deferred.tags,
      }));
    }
    if (delivered.length > 0) {
      // 捕获钩子完成前的即时注入；钩子完成后恢复总线投递。
      const injected: EventEnvelope[] = [];
      this.deliveryCollector = injected;
      this.deliveryDependencies = verifiedDeliveryDependencies(delivered,
        (span, text) => this.resolveSourceDependency(span, text),
        (sources, inspection) => persona.validateEvidenceForRequest?.(sources, inspection) ?? false,
        this.generationEvidenceReadonly(this.mainTrack?.id ?? this.d.decl.id));
      try {
        // 同步钩子不经过 await，收集范围仍只是钩子本身的执行期。
        const pending = persona.onDelivery?.({ events: [...delivered] });
        if (pending) await pending;
      } catch (e) {
        log.warn('onDelivery钩子异常', { err: e });
      } finally {
        this.deliveryCollector = null;
        this.deliveryDependencies = null;
      }
      delivered.push(...injected);
    }
    const lines: string[] = [];
    const events: EventEnvelope[] = [];
    const internals: EventEnvelope[] = [];
    const evidence: EvidenceAttachment[] = [];
    const sourceDependencySpans: SourceDependencySpan[] = [];
    const sourceMapSpans: SourceMapSpan[] = [];
    let textLength = 0;
    let ephemeralCount = 0;
    for (const e of delivered) {
      if (e.origin === 'internal') {
        if (lines.length > 0) textLength++;
        for (const span of e.sourceMapSpans ?? []) sourceMapSpans.push({ ...structuredClone(span), start: span.start + textLength, end: span.end + textLength });
        copyEvidenceAt(evidence, e.evidence, textLength);
        const dependency = e.sourceDependencies;
        if (dependency?.contentDigest === digestText(e.text)) {
          sourceDependencySpans.push({ start: textLength, end: textLength + e.text.length,
            digest: dependency.contentDigest, exposedSources: dependency.exposedSources, proofId: dependency.proofId });
        }
        lines.push(e.text);
        textLength += e.text.length;
        internals.push(e);
        if (e.ephemeral) ephemeralCount++;
      } else events.push(e);
    }
    const inUser = this.eventDelivery() === 'user';
    if (events.length > 0 && inUser) {
      if (lines.length > 0) textLength++;
      let eventOffset = textLength;
      for (const event of events) {
        copyEvidenceAt(evidence, event.evidence, eventOffset);
        copySourceMapAt(sourceMapSpans, event.sourceMapSpans, eventOffset);
        eventOffset += event.text.length + 1;
      }
      const eventText = renderEventLines(events);
      lines.push(eventText);
      textLength += eventText.length;
    }
    // 仅当整条消息都可清除时标记 ephemeral，混合消息需保留其他内容。
    const ephemeral = ephemeralCount > 0 && ephemeralCount === internals.length && events.length === 0;
    if (!this.active(generation)) return false;
    this.dropEphemeral();
    if (lines.length > 0) {
      const msg: ContextRecord = message('user', lines.join('\n'));
      if (ephemeral) msg.context.ephemeral = true;
      if (evidence.length > 0) msg.context.evidence = evidence;
      if (sourceMapSpans.length > 0) msg.context.sourceMapSpans = sourceMapSpans;
      // user 模式下事件块接在内部行后面:sidecar 的位置从那一段之后起算
      if (events.length > 0 && inUser) {
        const base = lines.slice(0, -1).reduce((n, l) => n + l.length + 1, 0);
        msg.context.frame = { events: frameEventRefs(events, base) };
        msg.context.sourceIndependentSpans = independentEventSpans(events, base);
        sourceDependencySpans.push(...dependencyEventSpans(events, base));
      }
      if (sourceDependencySpans.length > 0) msg.context.sourceDependencySpans = sourceDependencySpans;
      const blobs = eventBlobs(inUser ? [...internals, ...events] : internals);
      if (blobs.length > 0) msg.context.blobs = blobs;
      session.append(msg);
    }
    if (events.length > 0 && !inUser) this.appendEventFrame(events);
    this.noteHandled(delivered, generation);
    this.notifySettled(delivered, 'delivered');
    const changed = lines.length > 0 || events.length > 0;
    if (changed) this.batchesHandled++;
    return changed;
  }

  /** 候选选择由来源 World 决定；Core 组批、校验来源引用并收集输出。 */
  private prepareCandidateProjections(
    batch: readonly WakeItem[],
    generation: number,
  ): Map<number, PreparedCandidateProjection[]> {
    const groups: Array<{
      source: string;
      origin: EventEnvelope['origin'];
      project: CandidateProjector;
      entries: Array<{ batchIndex: number; candidate: CandidateEventSpec }>;
    }> = [];
    for (let batchIndex = 0; batchIndex < batch.length; batchIndex++) {
      const candidate = batch[batchIndex].candidate;
      if (!candidate) continue;
      let group = groups.find((value) =>
        value.source === candidate.source &&
        value.origin === candidate.origin &&
        value.project === candidate.project);
      if (!group) {
        group = { source: candidate.source, origin: candidate.origin, project: candidate.project, entries: [] };
        groups.push(group);
      }
      group.entries.push({ batchIndex, candidate });
    }

    const prepared = new Map<number, PreparedCandidateProjection[]>();
    for (const group of groups) {
      try {
        const projected = group.project(group.entries.map((entry) => entry.candidate));
        if (!this.active(generation)) return new Map();
        const claimed = new Set<number>();
        for (const projection of projected) {
          const indexes = [...new Set(projection.candidateIndexes)].sort((a, b) => a - b);
          const invalid = indexes.length === 0 || indexes.some((index) =>
            !Number.isInteger(index) || index < 0 || index >= group.entries.length || claimed.has(index));
          if (invalid) {
            this.d.log.warn('候选投影含无效或重复源引用,已跳过整条投影', { source: group.source });
            continue;
          }
          for (const index of indexes) claimed.add(index);
          const anchor = group.entries[indexes[0]].batchIndex;
          const sourceCursors = indexes.flatMap((index) =>
            group.entries[index].candidate.sourceEvents.map((event) => event.cursor));
          const list = prepared.get(anchor) ?? [];
          list.push({
            source: group.source,
            origin: group.origin,
            event: projection.event,
            sourceCursors,
          });
          prepared.set(anchor, list);
        }
      } catch (error) {
        this.d.log.warn('候选投影失败,本批候选只保留归档', {
          source: group.source,
          err: error,
        });
      }
    }
    return prepared;
  }

  /** 每批投递前删除带 ephemeral 标记的旧消息；重启读回的标记同样有效。 */
  private dropEphemeral(): void {
    const { session } = this.d;
    if (!session.records.some((m) => m.context.ephemeral)) return;
    const kept = session.records.filter((m) => !m.context.ephemeral);
    const dropped = session.records.length - kept.length;
    session.reset(kept);
    this.d.transcript?.boundary('ephemeral-drop', { dropped });
  }

  /**
   * 前面没有同 call_id 的 function_call 的回执会让每次请求被上游拒绝，读回时从 session 删去。
   * 原记录整条写进本次 run 的 transcript 边界记录，日志给出行号和正文开头。
   */
  private dropOrphanResults(): void {
    const { session, log } = this.d;
    const calls = new Set<string>();
    const orphans: Array<{ line: number; callId: string; record: ContextRecord }> = [];
    session.records.forEach((record, index) => {
      const { item } = record;
      if (item.type === 'function_call') calls.add(item.call_id);
      else if (item.type === 'function_call_output' && !calls.has(item.call_id)) orphans.push({ line: index + 1, callId: item.call_id, record });
    });
    if (orphans.length === 0) return;
    for (const { line, callId, record } of orphans) {
      log.error('session 里有找不到调用的工具回执,已从上下文删去', {
        callId,
        ts: record.context.ts ?? null,
        file: 'session-main.jsonl',
        line,
        preview: textOf(record).slice(0, ORPHAN_PREVIEW_CHARS),
      });
    }
    const dropped = new Set(orphans.map((o) => o.record));
    session.reset(session.records.filter((record) => !dropped.has(record)));
    this.d.transcript?.boundary('orphan-result-drop', {
      dropped: orphans.map(({ line, record }) => ({ line, item: record.item, context: record.context })),
    });
  }

  private verifyWorldSlice(text: string, start: number, end: number,
    context: (start: number, end: number) => ContextRecord['context']): boolean {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) return false;
    try {
      const local = message('user', text.slice(start, end), context(0, end - start));
      const inspection = inspectContextEvidence([local], {
        generationEvidence: this.generationEvidenceReadonly(this.mainTrack?.id ?? this.d.decl.id),
        verifyDependency: (span, value) => this.resolveSourceDependency(span, value),
        canonicalizeSource: (source) => this.d.persona.canonicalizeEvidenceSource?.(source) ?? null,
      });
      return inspection.mappingState === 'complete' && (inspection.exposedSources.length === 0
        || this.d.persona.validateEvidenceForRequest?.(inspection.exposedSources, inspection) === true);
    } catch { return false; }
  }

  /** Validates World claims before they can be persisted and recovered. */
  admitWorldEvidence(text: string, claims: readonly EvidenceAttachment[] | undefined): EvidenceAttachment[] {
    if (!Array.isArray(claims)) return [];
    return claims.filter(attachment => attachment?.segment
      && this.verifyWorldSlice(text, attachment.segment.start, attachment.segment.end, (start, end) => ({
        evidence: [{ ...attachment, segment: { ...attachment.segment, start, end } }],
      }))).map(attachment => structuredClone(attachment));
  }

  private admitHostSourceMaps(text: string, claims: readonly SourceMapSpan[] | undefined): SourceMapSpan[] {
    if (!Array.isArray(claims)) return [];
    return claims.filter(span => !!span && span.origin === 'core-generated'
      && Number.isInteger(span.start) && Number.isInteger(span.end)
      && span.start >= 0 && span.end > span.start && span.end <= text.length
      && span.digest === digestText(text.slice(span.start, span.end)))
      .map(span => structuredClone(span));
  }

  private admitWorldSourceMaps(text: string, claims: readonly SourceMapSpan[] | undefined): SourceMapSpan[] {
    if (!Array.isArray(claims)) return [];
    return claims.filter(span => {
      if (!span || span.origin === 'core-generated' || span.origin === 'user-input' || span.origin === 'user-config') return false;
      if (span.origin === 'unknown-derived' || span.origin === 'unverified-derived') return true;
      return this.verifyWorldSlice(text, span.start, span.end, (start, end) => ({ sourceMapSpans: [{ ...span, start, end }] }));
    }).map(span => structuredClone(span));
  }

  /** 延迟渲染应读取当前状态；null、超时或异常均不归档、不投递，超时与异常记录日志。 */
  private async renderDeferred(spec: DeferredEventSpec, generation: number): Promise<DeferredRendered | null> {
    const { log } = this.d;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeout = new Promise<typeof RENDER_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(RENDER_TIMED_OUT), RENDER_DEADLINE_MS);
      });
      const out = await Promise.race([Promise.resolve(spec.render()), timeout]);
      if (!this.active(generation)) return null;
      if (out === RENDER_TIMED_OUT) {
        log.warn("延迟渲染超时，该项未归档、未投递", { type: spec.type, source: spec.source });
        return null;
      }
      return out;
    } catch (e) {
      log.warn("延迟渲染失败，该项未归档、未投递", { type: spec.type, source: spec.source, err: e });
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 以合成调用及回执承载外部正文，不新增模型请求。
   * 该模式下 user 消息仅承载内部文本。
   */
  private appendEventFrame(events: EventEnvelope[]): void {
    const { session } = this.d;
    const id = `evf_${events[events.length - 1].cursor}`;
    const frameCall = functionCall(id, EXTERNAL_EVENT_FRAME, '{}');
    frameCall.context.sourceIndependentItemDigest = digestText(JSON.stringify(inputItem(frameCall)));
    session.append(frameCall);
    const header = eventFrameHeader(events.length);
    const blobs = eventBlobs(events);
    const evidence: EvidenceAttachment[] = [];
    const sourceMapSpans: SourceMapSpan[] = [];
    let offset = header.length + 1;
    for (const event of events) {
      copyEvidenceAt(evidence, event.evidence, offset);
      copySourceMapAt(sourceMapSpans, event.sourceMapSpans, offset);
      offset += event.text.length + 1;
    }
    const body = [header, renderEventLines(events)].join('\n');
    session.append(functionResult(id, body, {
      frame: { events: frameEventRefs(events, header.length + 1) },
      sourceIndependentSpans: [
        { start: 0, end: header.length, digest: digestText(header), origin: 'core-generated' },
        ...independentEventSpans(events, header.length + 1),
      ],
      sourceDependencySpans: dependencyEventSpans(events, header.length + 1),
      ...(sourceMapSpans.length > 0 ? { sourceMapSpans } : {}),
      ...(blobs.length > 0 ? { blobs } : {}),
      ...(evidence.length > 0 ? { evidence } : {}),
    }));
  }

  /**
   * 丢弃模型返回的保留帧调用并记录日志，其余调用照常执行。
   * 删除后没有工具调用的响应按自然结束处理。
   */
  private dropReservedCalls(records: ContextRecord[]): ContextRecord[] {
    return records.filter(entry => {
      const item = entry.item;
      if (item.type !== 'function_call' || !RESERVED_FRAME_NAMES.has(item.name)) return true;
      this.d.log.info('模型仿造保留帧调用,已丢弃', { name: item.name, callId: item.call_id });
      return false;
    });
  }

  /**
   * 投递水位仅推进已了结事件的连续前缀，不跨越未投递外部事件。遍历和推进均使用存储位置游标，不使用信封自报的 cursor。
   */
  private noteHandled(delivered: readonly EventEnvelope[], generation: number): void {
    if (!this.active(generation)) return;
    const { state, store } = this.d;
    for (const event of delivered) this.deliveredCursors.add(event.cursor);
    let top = state.data.lastDeliveredCursor;
    const latest = store.latestCursor();
    for (let c = top + 1; c <= latest; c++) {
      const next = store.get(c);
      // 清空分片或跳过损坏行留下的空位没有可投递内容，不阻止水位推进。
      if (next) {
        // 未处理的 archive-only 项必须保留在水位之后，重启才会补投。
        // 已处理项由 settledArchives 标识。
        const skippable = next.origin === 'internal'
          || (next.contextDelivery === 'archive-only' && this.settledArchives.has(c));
        // 集合记录存储位置；装载期重排保证 next.cursor === c。
        if (!skippable && !this.deliveredCursors.has(c)) break;
      }
      this.deliveredCursors.delete(c);
      this.settledArchives.delete(c);
      top = c;
    }
    if (top === state.data.lastDeliveredCursor) return;
    state.data.lastDeliveredCursor = top;
    state.save();
  }

  /** session 开场时调用 Persona 钩子；未注入时不添加开场文本。 */
  private pushOpening(reason: SessionOpeningReason): void {
    const { persona, log } = this.d;
    try {
      persona.onOpening?.({ reason });
    } catch (e) {
      log.warn('onOpening钩子异常', { err: e });
    }
  }

  /**
   * 重启时补投水位之后的外部事件；内部事件不跨重启投递。
   * session 里已有事件块记着的事件已经投递过，不再补投。
   * archive-only 已被投影引用则不重复投递，未被引用则按原文补投。超过条数上限时只入队最近一段，更早事件结清水位。
   */
  private requeueUndelivered(): EventEnvelope[] {
    const { bus, session, state, store, log } = this.d;
    // 水位只推进连续前缀，前面有未了结的事件时，已进 session 的后续事件仍在水位之后
    const inSession = new Set<number>();
    for (const { context } of session.records) for (const ref of context.frame?.events ?? []) {
      if (ref.cursor > state.data.lastDeliveredCursor) inSession.add(ref.cursor);
    }
    for (const c of inSession) this.deliveredCursors.add(c);
    // 推进水位前，先从已生成事件的引用恢复 settledArchives。
    // 否则重启前已处理的原始归档仍会阻止水位推进。
    const from = state.data.lastDeliveredCursor + 1;
    if (from > store.latestCursor()) {
      this.noteHandled([], this.generation);
      return [];
    }
    const after = store.range({ fromCursor: from });
    const referenced = new Set<number>();
    const withdrawn = new Set<number>();
    for (const event of after) {
      if (event.source === 'core' && event.type === WITHDRAWAL_TYPE) {
        const cursor = (event.meta as { cursor?: unknown } | undefined)?.cursor;
        if (typeof cursor === 'number') withdrawn.add(cursor);
        continue;
      }
      if (event.contextDelivery !== 'deliver') continue;
      const cursors = (event.meta as { sourceCursors?: unknown } | undefined)?.sourceCursors;
      if (!Array.isArray(cursors)) continue;
      for (const c of cursors) if (typeof c === 'number') referenced.add(c);
    }
    for (const c of referenced) this.settledArchives.add(c);
    // 撤回的事件按已了结处理，水位可越过。
    for (const c of withdrawn) this.deliveredCursors.add(c);
    this.noteHandled([], this.generation);
    const pending = after.filter((event) => event.origin === 'external' && !withdrawn.has(event.cursor) && !inSession.has(event.cursor)
      && (event.contextDelivery !== 'archive-only' || !referenced.has(event.cursor)));
    if (pending.length === 0) return [];

    const skipped = Math.max(0, pending.length - MAX_REQUEUE);
    const kept = skipped > 0 ? pending.slice(skipped) : pending;
    if (skipped > 0) {
      const stale = pending.slice(0, skipped);
      state.data.lastDeliveredCursor = Math.max(state.data.lastDeliveredCursor, kept[0].cursor - 1);
      state.save();
      log.warn('重启补投超过上限,更早的一段按上一世代结清,不进上下文', {
        skipped,
        requeued: kept.length,
        max: MAX_REQUEUE,
        earliestTs: stale[0].ts,
        latestTs: stale[stale.length - 1].ts,
      });
    }
    for (const event of kept) bus.push({ event }, { trigger: 'piggyback' });
    log.info('重启补投:水位之后还没进过 session 的外部事件已重新入队', {
      count: kept.length,
      fromCursor: kept[0].cursor,
    });
    const originals = kept.filter((event) => event.contextDelivery === 'archive-only');
    if (originals.length > 0) {
      log.warn('补投里有没等到投影的原始归档,按原文补投', {
        count: originals.length,
        sources: [...new Set(originals.map((event) => event.source))],
        earliestTs: originals[0].ts,
        latestTs: originals[originals.length - 1].ts,
      });
    }
    return kept;
  }

  private async bootstrap(generation: number): Promise<void> {
    if (!this.active(generation)) return;
    const { session, log } = this.d;
    // 恢复窗口内的失败记录，供重启后的首次成功报告。
    if (this.pruneStalls()) this.d.state.save();
    if (this.stallSince !== 0) {
      const carried = this.stallAt.filter((t) => t >= this.stallSince).length;
      log.warn('已恢复上一进程的 LLM 连续失败记录', {
        since: new Date(this.stallSince).toISOString(),
        count: carried,
      });
      // 已达到阈值的持久记录不重复告警，恢复时仍报告解除。
      this.stallAlarmActive = carried >= STALL_ALERT_THRESHOLD;
    }
    const requeued = this.requeueUndelivered();
    this.quarantineUnattributedHostLines(session);
    if (session.records.length > 0 && (this.d.requireCompleteEvidence || this.d.persona.revalidateSourceDependencies)) {
      await this.performSystemPrefixReload(generation);
      if (!this.active(generation)) return;
    }
    if (session.records.length > 0 || requeued.length > 0) {
      await this.recoverSourceDependencyProofs(session.records, requeued);
    }
    if (!this.active(generation)) return;
    if (session.records.length === 0) {
      const system = await this.buildSystem();
      if (!this.active(generation)) return;
      session.append(system);
      this.pushOpening('new');
      log.info('bootstrap:全新session');
      return;
    }

    this.dropOrphanResults();
    const unanswered = new Set<string>();
    for (const { item } of session.records) {
      if (item.type === 'function_call') unanswered.add(item.call_id);
      if (item.type === 'function_call_output') unanswered.delete(item.call_id);
    }
    for (const id of unanswered) {
      session.append(functionResult(id, MISSING_RESULT_RESTART, {
        sourceMapSpans: [{ start: 0, end: MISSING_RESULT_RESTART.length, digest: digestText(MISSING_RESULT_RESTART), origin: 'core-generated' }],
      }));
    }

    // Prefix reload and orphan cleanup may replace the session records; recover after them.
    await this.recoverGenerationEvidenceProofs(session.records);
    this.pushOpening('restarted');
    log.info('bootstrap:重启恢复');
  }

  /**
   * Old sessions can carry Host lines written before a line had a source map (notably the
   * heartbeat "quiet time" notice). A user turn always carries a user-input span or a frame, so
   * a user message with no attribution at all is a Host line, not the person's text. Such a line
   * cannot be verified and would block every later dispatch, so it is archived and removed from
   * the request view instead of being promoted to trusted text.
   */
  private quarantineUnattributedHostLines(session: SessionLog): void {
    const records = session.records;
    const keep = records.filter(record => !isUnattributedHostLine(record));
    const removed = records.length - keep.length;
    if (removed === 0) return;
    let archived = '';
    try { archived = session.archiveSnapshot(); } catch (e) {
      this.d.log.warn('无法归档旧 session，未移除来源不明的 Host 行', { err: e });
      return;
    }
    session.reset(keep);
    this.d.log.warn('已隔离没有来源映射的旧 Host 行', { removed, archived: archived.split('/').pop() ?? '' });
  }

  private async recoverSourceDependencyProofs(records: readonly ContextRecord[], events: readonly EventEnvelope[]): Promise<void> {
    const recover = this.d.persona.revalidateSourceDependencies;
    if (!recover) return;
    let entries;
    try {
      entries = await recover.call(this.d.persona, records, events);
    } catch {
      this.d.log.warn('重启后的来源依赖 read-back 失败');
      return;
    }
    const rejected = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry.proofId !== 'string' || !entry.proofId.trim()
        || !/^[a-f0-9]{64}$/.test(entry.digest)
        || !validRecoveredSources(entry.persistedSources) || !validRecoveredSources(entry.currentSources)
        || !sameSourceContentSet(entry.persistedSources, entry.currentSources)) continue;
      if (rejected.has(entry.proofId)) continue;
      const next = {
        digest: entry.digest,
        persistedSources: structuredClone(entry.persistedSources),
        currentSources: structuredClone(entry.currentSources),
      };
      const previous = this.dependencyProofs.get(entry.proofId);
      // A revalidation may refresh epoch and receipt for the same source content; a
      // different source tuple or digest still rejects the proof.
      if (previous && (previous.digest !== next.digest
        || !sameSourceSet(previous.persistedSources, next.persistedSources)
        || !sameSourceContentSet(previous.currentSources, next.currentSources))) {
        this.dependencyProofs.delete(entry.proofId);
        rejected.add(entry.proofId);
        continue;
      }
      this.dependencyProofs.set(entry.proofId, next);
    }
  }

  async run(): Promise<void> {
    if (!this.activeNow()) return;
    const generation = this.generation;
    const { bus, log, persona, decl } = this.d;
    this.running = true;
    try {
      this.mainTrack = this.d.tracker?.open(decl.id, decl.label, {
        id: decl.id,
        messagesRef: () => this.d.session.records,
      }) ?? null;
      this.bindWorlds();
      await this.bootstrap(generation);
      if (!this.active(generation)) return;

      const stopSignal = new Promise<'stop'>((resolve) => {
        this.stopFn = () => resolve('stop');
      });

      // unref 避免巡查定时器阻止进程退出。
      this.watermarkAudit = setInterval(() => {
        try {
          this.auditDeliveryWatermark();
        } catch (e) {
          log.warn('水位自检异常', { err: e });
        }
      }, WATERMARK_AUDIT_INTERVAL_MS);
      this.watermarkAudit.unref?.();

      while (this.running) {
        const got = await Promise.race([bus.nextBatch(), stopSignal]);
        if (got === 'stop' || !this.running) break;
        const batch = got;

        // 空闲时由 WebUI 触发的截断/前缀重载可能仍在收尾；新 batch 等维护完成再投递。
        await this.maintenanceChain;
        if (!this.active(generation)) break;
        const sessionGeneration = this.generationScope.lease();
        const displayEvidence: GenerationEvidenceEnvelope[] = [];
        this.processingBatch = true;
        this.takeReadyBeforeRequest = false;
        try {
          const changed = await this.deliverBatch(batch, generation);
          if (!this.active(generation)) break;
          if (changed) {
            if (this.generationScope.isCurrent(sessionGeneration.token)) {
              await this.rounds(generation, sessionGeneration, displayEvidence);
            }
            if (!this.active(generation)) break;
            if (displayEvidence.length > 0 && (!this.generationScope.isCurrent(sessionGeneration.token)
              || !requestSourcesCurrent(displayEvidence,
                (sources, inspection) => persona.validateEvidenceForRequest?.(sources, inspection) === true))) {
              this.tapAbort(decl.outputTap, 'source evidence changed before display');
            }
            if (this.generationScope.isCurrent(sessionGeneration.token)) {
              this.enterPhase('idle');
              // 先执行本批登记的交接请求，再运行批末钩子与容量检查。
              await this.flushRequestedHandoff(generation);
              if (!this.active(generation)) break;
              await this.batchEndCheck(generation);
              if (!this.active(generation)) break;
            } else {
              this.enterPhase('idle');
            }
          } else {
            this.enterPhase('idle');
          }

          // 延迟渲染和 piggyback 项不阻止进入空闲钩子。
          if (this.generationScope.isCurrent(sessionGeneration.token) && bus.pendingImmediate() === 0 && persona.onIdle) {
            try {
              await persona.onIdle();
            } catch (e) {
              log.warn('onIdle钩子异常', { err: e });
            }
            if (!this.active(generation)) break;
          }
          // onIdle 等待期间也可能收到手动交接请求。
          if (this.generationScope.isCurrent(sessionGeneration.token)) await this.flushRequestedHandoff(generation);
        } finally {
          this.processingBatch = false;
        }
        // 异常退出由 stop 释放排队请求；只有正常批次边界执行重载与清空。
        await this.flushBoundaryMaintenance();
      }
    } finally {
      this.stop();
      this.seal();
    }
  }

  /** 本批模型调用共享 sess 关联字段；每轮更新 round、resp 和 call。 */
  private rounds(generation: number, lease: GenerationLease, displayEvidence: GenerationEvidenceEnvelope[]): Promise<void> {
    return withAnchors({ sess: this.d.decl.id, generationToken: lease.token }, async () => {
      try {
        await this.roundsInScope(generation, lease, displayEvidence);
      } finally {
        this.currentRound = null;
      }
    });
  }

  private tapAbort(tap: OutputTap | undefined, reason: string): void {
    try {
      tap?.onAbort?.(reason);
    } catch (tapErr) {
      this.d.log.warn('outputTap.onAbort异常', { err: tapErr });
    }
  }

  private async roundsInScope(generation: number, lease: GenerationLease, displayEvidence: GenerationEvidenceEnvelope[]): Promise<void> {
    const { llm, session, log, bus, decl } = this.d;
    const active = (): boolean => this.active(generation) && this.generationScope.isCurrent(lease.token);
    const schemas = this.getToolSchemas();
    const schemaDigests = new Map(schemas.map(schema => [schema.name, toolSchemaDigest(schema)]));
    const availableTools = (): ToolDef[] => this.d.requireCompleteEvidence
      ? this.toolDefs.filter(tool => schemaDigests.get(tool.name) === toolSchemaDigest(tool) && schemaDigests.get(tool.name) !== null)
      : this.toolDefs;
    const caps = decl.rounds();
    this.roundsLastBatch = 0;
    // tap 接收流式增量；其异常只记日志，不中断模型调用。
    const tap = decl.outputTap;
    const resubmit = this.d.resubmit ?? DEFAULT_RESUBMIT;
    let consecutiveFailures = 0;
    let resubmits = 0;

    for (let round = 1; ; round++) {
      if (!active()) return;
      this.roundsLastBatch = round;
      let spec: ModelSpec;
      try { spec = this.d.spec(); } catch (error) {
        log.warn('模型配置不可用', { error: String(error) });
        return;
      }
      if (this.takeReadyBeforeRequest) {
        this.takeReadyBeforeRequest = false;
        const ready = bus.takeIfReady();
        if (ready) {
          await this.deliverBatch(ready, generation, round);
          if (!active()) return;
        }
      }
      // 后续轮输入超限时结束本批，由批末检查执行交接。
      // 首轮仍处理本批新投递的事件；上一批的容量检查已在批末执行。
      if (round > 1) {
        const hard = this.exceededHardLimit();
        if (hard !== null) {
          log.warn('计数越过模型上下文上限,本批在轮边界收束,批末交接', { round, estTokens: this.estTokens(), hardTokens: hard });
          this.finishTurn();
          return;
        }
      }

      const queuedEvents: EventEnvelope[] = [];
      const roundNo = ++this.roundSeq;
      setAnchors({ round: roundNo, resp: undefined, call: undefined, providerGenerationId: undefined, providerAttemptId: undefined });
      const flight: Flight = {
        controller: new AbortController(), interrupt: new AbortController(), phase: 'model',
        externalized: false, interrupted: false, abortReason: null, generationToken: lease.token, tap,
      };
      this.currentRound = flight;
      this.enterPhase('model', { round });
      const sentRequests: GenerationEvidenceEnvelope[] = [];
      let sourceInvalidated = false;
      const outputActive = (): boolean => {
        if (!active()) return false;
        if (!this.d.requireCompleteEvidence) return true;
        if (!sourceInvalidated && requestSourcesCurrent(sentRequests,
          (sources, inspection) => this.d.persona.validateEvidenceForRequest?.(sources, inspection) === true)) return true;
        sourceInvalidated = true;
        return false;
      };
      const ctx: ToolCallContext = {
        role: decl.id,
        log,
        sessionId: this.mainTrack?.id ?? decl.id,
        generationToken: lease.token,
        generationSignal: lease.signal,
        shutdownSignal: this.shutdown.signal,
        round: roundNo,
        // interruptible 工具在 runToolHandler 里再合并本轮的 interrupt 信号。
        signal: this.shutdown.signal,
        queueExternalEvents: (events) => {
          if (outputActive()) queuedEvents.push(...events);
        },
      };
      // 工具调用闭合后可提前执行；协议层保证闭合顺序与消息内顺序一致。
      // barrierAfter 阻止之后的调用提前执行。
      const eager = tap && !this.d.requireCompleteEvidence
        ? new EagerDispatch(
            availableTools, ctx, log, decl.id, this.d.toolLog,
            active,
            (name) => this.d.toolOwner?.(name),
            flight.interrupt.signal,
            () => (flight.interrupted ? NOT_EXECUTED_INTERRUPTED : null),
            this.toolStarted,
            (work, interruptible) => this.generationScope.trackWork(lease, 'tool', interruptible, work),
            outputActive,
          )
        : null;
      /**
       * preempt 或 interrupt 取消模型轮后，在同一批内接收新事件并开始下一轮；被取消的轮计入轮数。
       * 没有就绪事件或已到硬上限时结束本次唤醒，就绪事件留给下一批。
       */
      const resumeAfterCancel = async (arrivedEarly: EventEnvelope[]): Promise<boolean> => {
        flight.phase = 'done';
        const ready = round < caps.hard ? bus.takeIfReady() : null;
        const arrived: WakeItem[] = [...arrivedEarly.map((event) => ({ event })), ...(ready ?? [])];
        if (!ready) {
          for (const item of arrived) bus.push(item, { trigger: 'flush' });
          this.finishTurn();
          return false;
        }
        await this.deliverBatch(arrived, generation, round);
        return active();
      };
      // 轮级观测:首个内容事件的延迟、模型往返、工具阻塞,一轮一条 debug 记录(event=round)。
      const roundStart = Date.now();
      let ttftMs: number | null = null;
      let llmMs: number | null = null;
      let toolMs = 0;
      const noteRound = (outcome: string, extra: Record<string, unknown> = {}): void => {
        log.emit('debug', '一轮收束', { event: 'round', data: {
          round: roundNo, outcome, llmMs, ttftMs, outputTokens: meters?.output ?? null, toolMs, ...extra,
        } });
      };
      const bufferedEvents: StreamEvent[] = [];
      const emitTap = (event: StreamEvent): void => {
        if (!tap) return;
        if (event.type === 'response.created') setAnchors({ resp: event.response.id });
        const tappedEffect = tap.externalizes ? tap.externalizes(event) : defaultExternalizes(event);
        if (tappedEffect || (event.type === 'response.output_item.done' && event.item?.type === 'function_call' && event.item.status === 'completed')) flight.externalized = true;
        eager?.onEvent(event);
        try { tap.onEvent(event); } catch (error) { log.warn('outputTap.onEvent异常', { err: error }); }
      };
      const tapEvents = tap ? {
        onEvent: (event: StreamEvent): void => {
          if (!outputActive() || flight.controller.signal.aborted) return;
          if (ttftMs === null && ('delta' in event || event.type === 'response.output_item.added')) ttftMs = Date.now() - roundStart;
          if (this.d.requireCompleteEvidence) bufferedEvents.push(structuredClone(event));
          else emitTap(event);
        },
      } : undefined;
      let assistant: ContextRecord[];
      let responseEnvelope: GenerationEvidenceEnvelope | null = null;
      let meters: TokenMeters | null = null;
      const sessionId = this.mainTrack?.id ?? decl.id;
      if (this.d.requireCompleteEvidence && this.systemPrefixSourcesStale()) {
        this.recordGenerationEvidence({
          id: crypto.randomUUID(),
          sessionId,
          sessionGenerationToken: lease.token,
          providerGenerationId: null,
          providerAttemptId: null,
          responseId: null,
          responseJoinState: 'missing',
          requestState: 'unobserved',
          requestBlockReason: 'source-invalid',
          exposedSources: [],
          mappingState: 'stale',
          actualEvidenceUsed: 'unknown',
          outputToolCalls: [],
          items: [],
          serializedBodyDigest: '',
        });
        log.warn('系统前缀来源已失效,请求在序列化前阻断', { event: 'request-blocked-stale-prefix' });
        noteRound('source-invalid');
        this.finishTurn();
        return;
      }
      const outbound = this.outboundMessages();
      if (this.d.requireCompleteEvidence && this.d.persona.revalidateSourceDependencies) {
        const preCheck = inspectContextEvidence(outbound, {
          generationEvidence: this.generationEvidenceReadonly(this.mainTrack?.id ?? this.d.decl.id),
          verifyDependency: (span, text) => this.resolveSourceDependency(span, text),
          canonicalizeSource: (source) => this.d.persona.canonicalizeEvidenceSource?.(source) ?? null,
        });
        const preCurrent = preCheck.exposedSources.length === 0
          || this.d.persona.validateEvidenceForRequest?.(preCheck.exposedSources, preCheck) === true;
        if (preCheck.mappingState !== 'complete' || !preCurrent) {
          await this.recoverSourceDependencyProofs(outbound, []);
          if (!active()) return;
        }
      }
      const prefixHash = prefixFingerprint(outbound);
      const requestSchemas = this.d.selectToolsForRequest ? this.d.selectToolsForRequest(outbound, schemas) : schemas;
      const providerRequest = responseRequest(spec, outbound, requestSchemas);
      const discardInvalidSource = (attempts?: readonly import('./generation.ts').ProviderAttempt[]): void => {
        if (attempts) {
          this.linkSentAttempts(sentRequests, attempts);
          this.mainTrack?.recordAttempts(attempts, undefined, { outcome: 'discarded', prefixHash });
        }
        for (const envelope of sentRequests) {
          envelope.mappingState = combineEvidenceStates(envelope.mappingState, 'stale');
          this.recordGenerationEvidence(envelope);
        }
        for (const event of queuedEvents) bus.push({ event }, { trigger: 'flush' });
        queuedEvents.length = 0;
        this.tapAbort(tap, 'source evidence changed');
        noteRound('source-invalid');
        this.finishTurn();
      };
      try {
        // role 仅用于故障分类，不写入请求体。
        const llmStart = Date.now();
        let res: Awaited<ReturnType<typeof llm.respond>>;
        try {
          const response = llm.respond(providerRequest, {
            context: outbound, nativeSpec: spec,
            ...(tapEvents ?? {}),
            role: decl.id,
            sessionId: this.mainTrack?.id,
            onRequestReady: (info) => {
              if (this.d.requireCompleteEvidence) bufferedEvents.length = 0;
              return this.recordReadyRequest(info, outbound, sessionId, lease.token, sentRequests, active);
            },
            signal: AbortSignal.any([flight.controller.signal, lease.signal]),
          });
          res = await this.generationScope.trackWork(lease, 'provider', true, response);
        } finally {
          llmMs = Date.now() - llmStart;
        }
        if (!this.generationScope.isCurrent(lease.token)) {
          noteRound('generation-invalidated');
          return;
        }
        if (active() && !outputActive()) {
          discardInvalidSource(res.attempts);
          return;
        }
        const outputToolCalls = res.response.output.filter((item) => item.type === 'function_call')
          .map(item => ({ toolCallId: item.call_id, outputDigest: digestText(JSON.stringify(item)) }));
        responseEnvelope = this.responseEvidence(res.response.id, res.attempts, outputToolCalls, sentRequests, sessionId, lease.token);
        if (active() && this.d.requireCompleteEvidence
          && (!responseIdentityComplete(responseEnvelope) || sentRequests.at(-1) !== responseEnvelope)) {
          this.mainTrack?.recordAttempts(res.attempts, undefined, { outcome: 'discarded', prefixHash });
          this.tapAbort(tap, 'response evidence unresolved');
          noteRound('response-unmatched');
          this.finishTurn();
          return;
        }
        if (active() && this.d.requireCompleteEvidence) {
          displayEvidence.push(responseEnvelope);
          for (const event of bufferedEvents) {
            if (flight.controller.signal.aborted) break;
            if (!outputActive()) { discardInvalidSource(res.attempts); return; }
            emitTap(event);
          }
        }
        assistant = responseRecords(res.response, res.origin, { generationEvidenceId: responseEnvelope.id })
          .map(entry => ({ ...entry, context: { ...entry.context, generationEvidenceItemDigest: digestText(JSON.stringify(inputItem(entry))) } }));
        responseEnvelope.outputMessageDigests = assistant.filter(entry => entry.item.type === 'message' && entry.item.role === 'assistant')
          .map(entry => entry.context.generationEvidenceItemDigest!);
        responseEnvelope.outputReasoning = assistant.flatMap(entry => {
          if (entry.item.type !== 'reasoning') return [];
          const texts = reasoningTexts(entry.item);
          return [{
            itemDigest: entry.context.generationEvidenceItemDigest!,
            summaryDigest: digestText(texts.summary),
            contentDigest: digestText(texts.content),
          }];
        });
        const proof = res.response.status === 'completed' ? this.generationEvidenceProof(responseEnvelope) : null;
        if (proof) {
          const persisted = structuredClone(proof);
          assistant = assistant.map(entry => (
            (entry.item.type === 'message' && entry.item.role === 'assistant') || entry.item.type === 'function_call'
              || entry.item.type === 'reasoning'
              ? { ...entry, context: { ...entry.context, generationEvidenceProof: persisted } }
              : entry
          ));
        }
        this.recordGenerationEvidence(responseEnvelope);
        setAnchors({ resp: res.response.id });
        if (!this.active(generation) || flight.controller.signal.aborted) {
          if (this.active(generation) && flight.abortReason === 'interrupt') {
            // 打断与响应完成同时到达：完整响应作为已外化的输出保存，尚未执行的调用不执行。
            this.mainTrack?.recordAttempts(res.attempts, undefined, {
              prefixHash, ...(this.d.requireCompleteEvidence && !flight.externalized ? { outcome: 'discarded' as const } : {}),
            });
            if (!this.d.requireCompleteEvidence || flight.externalized) {
              await this.recordAbortedStream(assistant, eager, generation, lease, NOT_EXECUTED_INTERRUPTED);
              if (!this.active(generation)) return;
            }
            this.tapAbort(tap, ABORT_INTERRUPTED);
            noteRound('interrupted');
            if (await resumeAfterCancel(queuedEvents)) continue;
            return;
          }
          // 关机、换代或抢占丢弃已成功返回的结果时，仍记录这次调用的实际用量。
          this.mainTrack?.recordAttempts(res.attempts, undefined, { outcome: 'discarded', prefixHash });
          if (this.active(generation) && flight.abortReason === 'preempt') {
            this.tapAbort(tap, ABORT_PREEMPTED);
            noteRound('preempted');
            if (await resumeAfterCancel([])) continue;
            return;
          }
          this.tapAbort(tap, ABORT_SHUTDOWN);
          noteRound('discarded');
          this.finishTurn();
          return;
        }
        meters = res.attempts[res.attempts.length - 1].meters;
        this.lastUsage = usageCounters(meters);
        this.mainTrack?.recordAttempts(res.attempts, undefined, { prefixHash });
        this.noteStallsRecovered();
        consecutiveFailures = 0;
      } catch (e) {
        if (!this.generationScope.isCurrent(lease.token)) {
          noteRound('generation-invalidated');
          return;
        }
        if (active() && sentRequests.length > 0 && !outputActive()) {
          discardInvalidSource(e instanceof GenerationError ? e.attempts : []);
          return;
        }
        if (e instanceof GenerationError) {
          if (e.partial && !this.d.requireCompleteEvidence) {
            const outputToolCalls = e.partial.output.filter((item) => item.type === 'function_call')
              .map(item => ({ toolCallId: item.call_id, outputDigest: digestText(JSON.stringify(item)) }));
            responseEnvelope = this.responseEvidence(e.partial.id, e.attempts, outputToolCalls, sentRequests, sessionId, lease.token);
          } else this.linkSentAttempts(sentRequests, e.attempts);
        } else this.linkSentAttempts(sentRequests, []);
        if (flight.controller.signal.aborted) {
          this.recordFailedUsage(e, prefixHash);
          if (!this.active(generation) || flight.abortReason === 'shutdown') {
            this.tapAbort(tap, ABORT_SHUTDOWN);
            log.info('模型轮随关机终止');
            noteRound('shutdown');
            this.finishTurn();
            return;
          }
          const interrupted = flight.abortReason === 'interrupt';
          if (interrupted && e instanceof GenerationError && e.partial && !this.d.requireCompleteEvidence) {
            // 已外化的部分输出保存；提前执行的调用使用真实结果，其余调用不执行。
            await this.recordAbortedStream(responseRecords(e.partial, e.origin, responseEnvelope ? { generationEvidenceId: responseEnvelope.id } : {}), eager, generation, lease, NOT_EXECUTED_INTERRUPTED);
            if (!this.active(generation)) return;
          }
          this.tapAbort(tap, interrupted ? ABORT_INTERRUPTED : ABORT_PREEMPTED);
          log.info(interrupted ? '模型轮被新事件打断,已外化的输出保留' : '尚未外化的模型轮已被新输入抢占');
          noteRound(interrupted ? 'interrupted' : 'preempted');
          if (await resumeAfterCancel(queuedEvents)) continue;
          return;
        }
        this.recordFailedUsage(e, prefixHash);
        if (tap && e instanceof GenerationError && e.partial && !this.d.requireCompleteEvidence) {
          // 已向外发送的部分输出必须保存；已执行的工具调用使用真实结果配对。
          await this.recordAbortedStream(responseRecords(e.partial, e.origin, responseEnvelope ? { generationEvidenceId: responseEnvelope.id } : {}), eager, generation, lease);
          if (!this.active(generation)) {
            this.tapAbort(tap, ABORT_SHUTDOWN);
            return;
          }
          this.tapAbort(tap, e.message);
        }
        // 提前执行的工具可能已消费队列；失败后将这些事件退回总线。
        // 重试前重新接收已就绪事件，否则随下一批投递。
        for (const event of queuedEvents) {
          bus.push({ event }, { trigger: 'flush' });
        }
        // 上游报告输入超限时，不记入连续失败，结束本批后交接。
        if (e instanceof GenerationError && this.d.context.contextOverflow(e)) {
          log.warn('上游拒绝:输入超过模型上下文,本批结束即交接', { estTokens: this.estTokens(), hardTokens: this.d.context.hardTokens() });
          this.handoffRequested = true;
          noteRound('overflow');
          this.finishTurn();
          return;
        }
        consecutiveFailures++;
        const detail = {
          err: e,
          // 4xx 正文截断后记录；流内失败保留协议层提供的失败事件。
          ...(e instanceof GenerationError && e.body ? { body: e.body.slice(0, 500) } : {}),
          ...(e instanceof GenerationError ? { status: e.status } : {}),
          attempt: consecutiveFailures,
        };
        this.noteStalled(detail);
        // 按 ResubmitPolicy 重试，沿用已保存的部分输出与工具回执。
        const retryable = e instanceof GenerationError && e.retryable !== false
          && (e.status === 0 || e.status === 429 || e.status >= 500);
        if (retryable && consecutiveFailures <= resubmit.maxConsecutive && resubmits < resubmit.maxPerBatch && round < caps.hard) {
          resubmits++;
          const delayMs = resubmit.backoffMs[Math.min(consecutiveFailures, resubmit.backoffMs.length) - 1] ?? 0;
          log.warn('LLM 调用失败，退避后在本批内重试', { ...detail, resubmits, delayMs });
          noteRound('failed', { resubmit: true, delayMs });
          this.enterPhase('backoff', { round, retryAt: nowIso(this.d.cfg.timezone, new Date(Date.now() + delayMs)) });
          await this.backoff(delayMs);
          if (!active()) return;
          // 重试前先投递等待期间已就绪的事件。
          const ready = bus.takeIfReady();
          if (ready) {
            await this.deliverBatch(ready, generation, round);
            if (!active()) return;
          }
          continue;
        }
        log.error('LLM调用失败,本轮自然结束', detail);
        noteRound('failed', { resubmit: false });
        this.finishTurn();
        return;
      } finally {
        if (flight.phase === 'model') flight.phase = 'tools';
      }
      if (!active()) return;
      assistant = this.dropReservedCalls(assistant);
      const calls = assistant.flatMap(entry => entry.item.type === 'function_call' ? [entry.item] : []);
      this.pendingToolCalls = new Set(calls.map((call) => call.call_id));
      for (const entry of assistant) session.append(entry);
      if (meters && meters.input !== null && meters.output !== null) {
        this.anchor = { records: session.records.length, tokens: meters.input + meters.output, reasoningTokens: meters.reasoning ?? 0 };
      }
      if (tap) {
        try {
          tap.onRoundEnd?.();
        } catch (e) {
          log.warn('outputTap.onRoundEnd异常', { err: e });
        }
      }

      if (calls.length === 0) {
        noteRound('completed');
        this.finishTurn();
        return;
      }

      this.enterPhase('tools', { round });
      const results: ContextRecord[] = [];
      let barrierHit = false;
      // endsTurn 工具真正执行过(没被屏障跳过、参数合法)才算数
      let turnEnded = false;
      const toolsStart = Date.now();
      const discardDuringTools = (): void => {
        for (const call of calls) session.append(this.toolResult(call.call_id,
          { text: SOURCE_INVALID_OUTCOME }, responseEnvelope?.id, '', true));
        this.pendingToolCalls.clear();
        discardInvalidSource();
      };

      for (const call of calls) {
        if (!active()) return;
        if (!outputActive()) { discardDuringTools(); return; }
        if (call.status !== 'completed') {
          log.warn('工具调用未完成,不执行', { name: call.name, callId: call.call_id, status: String(call.status) });
          results.push(this.toolResult(call.call_id, { text: NOT_EXECUTED_INCOMPLETE }, responseEnvelope?.id, '', true));
          barrierHit = true;
          continue;
        }
        if (barrierHit) {
          results.push(this.toolResult(call.call_id, { text: NOT_EXECUTED_BARRIER }, responseEnvelope?.id, '', true));
          continue;
        }
        if (flight.interrupted && !eager?.has(call.call_id)) {
          results.push(this.toolResult(call.call_id, { text: NOT_EXECUTED_INTERRUPTED }, responseEnvelope?.id, '', true));
          continue;
        }

        let out: ToolOutcome;
        const def = availableTools().find((t) => t.name === call.name);
        if (!def) {
          out = { text: UNKNOWN_TOOL };
          const entry = withAnchors({ call: call.call_id }, () => recordToolCall(this.d.toolLog, decl.id, call.name, null, Date.now(), out));
          out.receiptRef = toolReceiptRef(entry);
          // The Host rendered this marker; it is not a World receipt and carries no World text.
          this.noteToolReceipt(responseEnvelope, call.call_id, out.receiptRef);
          results.push(this.toolResult(call.call_id, out, responseEnvelope?.id, '', true));
          continue;
        } else {
          const eagerOut = eager?.take(call.call_id);
          if (eagerOut !== undefined) {
            out = await eagerOut;
            if (!active()) return;
            if (!outputActive()) { discardDuringTools(); return; }
          } else {
            const args = parseToolArgs(call.arguments);
            if (args === null) {
              out = { text: TOOL_FAILED_BAD_ARGS, failed: true };
              const entry = withAnchors({ call: call.call_id }, () =>
                recordToolCall(this.d.toolLog, decl.id, def.name, null, Date.now(), out, this.d.toolOwner?.(def.name)));
              out.receiptRef = toolReceiptRef(entry);
              this.noteToolReceipt(responseEnvelope, call.call_id, out.receiptRef);
              results.push(this.toolResult(call.call_id, out, responseEnvelope?.id, '', true));
              if (def.barrierAfter) barrierHit = true;
              continue;
            }
            const isMemoryForget = def.name === 'memory_forget';
            out = await runToolHandler(
              def, args, ctx, call.call_id, decl.id, log, this.d.toolLog,
              active, this.d.toolOwner?.(def.name), flight.interrupt.signal, this.toolStarted,
              (work, interruptible) => this.generationScope.trackWork(lease, 'tool', interruptible, work),
              isMemoryForget ? active : outputActive,
              (original, forwarded) => {
                try {
                  if (this.d.toolOwner?.(call.name) && this.d.worldToolOutcomeTrust?.(call.name, original) === true) {
                    this.admittedWorldOutcomes.set(forwarded, digestText(original.text));
                  }
                } catch { /* The receipt remains unverified. */ }
              },
              (outcome) => { this.coreGeneratedOutcomes.add(outcome); },
            );
            if (!active()) return;
            if (isMemoryForget) {
              await this.recoverSourceDependencyProofs(this.outboundMessages(), []);
            } else if (!outputActive()) { discardDuringTools(); return; }
          }
          if (def.barrierAfter) barrierHit = true;
          if (def.endsTurn) turnEnded = true;
        }
        if (out.text.length > LARGE_RESULT_WARN_CHARS) {
          log.warn('工具回执过长,体积归 World 管', { tool: call.name, chars: out.text.length, limit: LARGE_RESULT_WARN_CHARS });
        }
        this.noteToolReceipt(responseEnvelope, call.call_id, out.receiptRef);
        results.push(this.toolResult(call.call_id, out, responseEnvelope?.id, call.name));
      }
      toolMs = Date.now() - toolsStart;
      flight.phase = 'done';

      if (round === caps.soft && results.length > 0) {
        const hint = caps.softHint?.();
        if (hint) {
          const last = results[results.length - 1];
          const prevText = textOf(last);
          const suffix = `\n${hint}`;
          const nextText = `${prevText}${suffix}`;
          const updated = withText(last, nextText);
          if (updated.context.sourceMapSpans?.length) {
            updated.context.sourceMapSpans = [
              ...updated.context.sourceMapSpans,
              {
                start: prevText.length,
                end: nextText.length,
                digest: digestText(suffix),
                origin: 'core-generated',
              },
            ];
          }
          results[results.length - 1] = updated;
        }
      }
      for (const result of results) session.append(result);
      this.pendingToolCalls.clear();

      // 工具执行期间消费或达到投递标准的事件接在本轮工具结果之后。
      const arrived: WakeItem[] = queuedEvents.map((event) => ({ event }));
      if (round < caps.hard && !turnEnded) {
        const ready = bus.takeIfReady();
        if (ready) arrived.push(...ready);
      }
      if (arrived.length > 0) {
        if (round >= caps.hard || turnEnded) {
          // 不再执行模型请求时，事件退回总线随下一批投递。
          for (const item of arrived) bus.push(item, { trigger: 'flush' });
        } else {
          await this.deliverBatch(arrived, generation, round);
          if (!this.active(generation)) return;
        }
      }

      // endsTurn 与自然结束使用同一出口；事件已退回总线。
      if (turnEnded) {
        noteRound('ended', { toolCalls: calls.length, arrived: arrived.length });
        this.finishTurn();
        return;
      }
      if (round >= caps.hard) {
        log.warn('硬上限强制结束本次唤醒', { round });
        noteRound('hard-cap', { toolCalls: calls.length, arrived: arrived.length });
        this.finishTurn();
        return;
      }
      noteRound('continue', { toolCalls: calls.length, arrived: arrived.length });
    }
  }

  /** 重新请求前等待；stop() 通过 backoffWake 提前结束等待。 */
  private backoff(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.backoffWake = null; resolve(); }, ms);
      this.backoffWake = () => { clearTimeout(timer); this.backoffWake = null; resolve(); };
    });
  }

  /**
   * 保存已经发送的部分响应。已执行调用使用实际结果；
   * 未执行调用补充未执行标记，保持后续请求的工具配对。
   */
  private async recordAbortedStream(
    partial: ContextRecord[],
    eager: EagerDispatch | null,
    generation: number,
    lease: GenerationLease,
    notExecuted = NOT_EXECUTED_STREAM_ABORTED,
  ): Promise<void> {
    const active = (): boolean => this.active(generation) && this.generationScope.isCurrent(lease.token);
    if (!active()) return;
    const { session } = this.d;
    // 断流的 partial 里同样丢保留帧调用:不落库,也不补机械回执
    partial = this.dropReservedCalls(partial);
    const generationEvidenceId = partial.find(entry => entry.context.generationEvidenceId)?.context.generationEvidenceId;
    const calls = partial.flatMap(entry => entry.item.type === 'function_call' ? [entry.item] : []);
    this.pendingToolCalls = new Set(calls.map((call) => call.call_id));
    for (const entry of partial) session.append(entry);
    if (calls.some((call) => eager?.has(call.call_id))) this.enterPhase('tools', { round: this.phase.round });
    for (const call of calls) {
      const ran = eager?.take(call.call_id);
      const out = ran !== undefined ? await ran : { text: notExecuted };
      if (!active()) return;
      session.append(this.toolResult(call.call_id, out, generationEvidenceId, ran !== undefined ? call.name : '', ran === undefined));
      this.pendingToolCalls.delete(call.call_id);
    }
    this.pendingToolCalls.clear();
  }

  /** 运维显式丢弃的即时事件也结清水位，但不写入 session。 */
  acknowledgeDiscarded(events: readonly EventEnvelope[]): void {
    this.noteHandled(events, this.generation);
  }

  /**
   * 事件库追加撤回记录并结清水位；重启补投按记录跳过该事件。事件此时已离开队列，循环停止后
   * 仍写记录，水位由重启时按记录结清。
   */
  recordWithdrawn(event: EventEnvelope): void {
    const { store, cfg } = this.d;
    store.append({
      type: WITHDRAWAL_TYPE,
      ts: nowIso(cfg.timezone),
      source: 'core',
      origin: 'internal',
      text: `withdrawn #${event.cursor}`,
      meta: { cursor: event.cursor },
    });
    this.noteHandled([event], this.generation);
  }

  /** 按事件来源通知产生它们的 World;钩子异常记 warn。 */
  notifySettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    if (!this.activeNow() || events.length === 0) return;
    for (const world of this.d.worlds.all()) {
      if (!world.onEventsSettled) continue;
      const own = events.filter((e) => e.source === world.id);
      if (own.length === 0) continue;
      try {
        world.onEventsSettled(own, outcome);
      } catch (e) {
        this.d.log.warn('World 事件结清钩子异常', { id: world.id, err: e });
      }
    }
  }

  /** 按请求内容估算，排除不会回传的历史推理。 */
  private estimateOutbound(msgs: readonly ContextRecord[]): number {
    const view = this.d.cfg.context.keepPastThinking ? msgs : withoutPastReasoning(msgs);
    return this.d.context.estimateTokens(view);
  }

  /**
   * 使用上次成功请求的 token 计数，加上此后新增条目的本地估算。
   * 禁用历史推理时扣除上次输出中的推理量；无上游计数时估算完整请求，含合成首轮对话。
   */
  estTokens(): number {
    const { anchor } = this;
    const records = this.d.session.records;
    if (anchor && records.length >= anchor.records) {
      const keep = this.d.cfg.context.keepPastThinking;
      return anchor.tokens - (keep ? 0 : anchor.reasoningTokens) + this.estimateOutbound(records.slice(anchor.records));
    }
    return this.estimateOutbound(this.outboundMessages());
  }

  /** 上游已计数的部分；全部由本地估算时为 0。 */
  private countedTokens(): number {
    const { anchor } = this;
    if (!anchor || this.d.session.records.length < anchor.records) return 0;
    return anchor.tokens - (this.d.cfg.context.keepPastThinking ? 0 : anchor.reasoningTokens);
  }

  /** 主 session 的计数与物理上限(sessionInfo 查询面的数据源)。 */
  contextGauge(): { estTokens: number; hardTokens: number | null } {
    return { estTokens: this.estTokens(), hardTokens: this.d.context.hardTokens() };
  }

  /** 一批结束后调用 Persona 钩子，再检查是否超过模型容量；超限时强制交接。 */
  private async batchEndCheck(generation: number): Promise<void> {
    const { persona, log } = this.d;
    try {
      persona.onBatchEnd?.();
    } catch (e) {
      log.warn('onBatchEnd钩子异常', { err: e });
    }
    if (await this.flushRequestedHandoff(generation)) return;
    if (!this.active(generation)) return;
    const hard = this.exceededHardLimit();
    if (hard !== null) {
      log.warn('计数越过模型上下文上限,强制交接', { estTokens: this.estTokens(), hardTokens: hard, model: this.d.spec().model });
      this.forcedHandoffHard = hard;
      await this.handoffContext();
    }
  }

  /**
   * 计数检查：越过 hardTokens 且应按计数收束或强制交接时返回该上限，否则返回 null。
   * 计数在上限内时清空连续记录与不可达标记。上一批已按计数强制交接、计数仍越过同一上限时，
   * 记该上限不可达并报一次错，不再交接；服务拒绝超长输入与手动交接不经过这里，不改变两项记录。
   */
  private exceededHardLimit(): number | null {
    const hard = this.d.context.hardTokens();
    if (hard === null) return null;
    const estTokens = this.estTokens();
    if (estTokens <= hard) {
      this.forcedHandoffHard = null;
      this.hardLimitUnreachable = null;
      return null;
    }
    if (hard === this.hardLimitUnreachable) return null;
    if (hard !== this.forcedHandoffHard) return hard;
    this.hardLimitUnreachable = hard;
    this.d.log.error('上一批按计数强制交接后,计数仍越过模型上下文上限,这个上限下不再按计数收束或强制交接;计数回到上限内或上限改变后恢复', {
      hardTokens: hard, estTokens, model: this.d.spec().model,
    });
    return null;
  }

  /**
   * 统一交接入口。事务是单实例的:阈值触发与运维手动请求复用同一个
   * Promise,Persona的策略因此不会被重复拉起。
   */
  handoffContext(): Promise<void> {
    const generation = this.generation;
    if (!this.active(generation)) return Promise.resolve();
    if (this.truncatePromise) return this.truncatePromise;
    let tracked: Promise<void>;
    tracked = this.enqueueMaintenance(async () => {
      this.enterPhase('handoff');
      try {
        await this.performHandoff(generation);
      } finally {
        this.enterPhase('idle');
      }
    }, generation).finally(() => {
      if (this.truncatePromise === tracked) this.truncatePromise = null;
    });
    this.truncatePromise = tracked;
    return tracked;
  }

  private enqueueMaintenance(task: () => Promise<void>, generation: number): Promise<void> {
    const guarded = (): Promise<void> => this.active(generation) ? task() : Promise.resolve();
    const run = this.maintenanceChain.then(guarded, guarded);
    this.maintenanceChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * 运维入口：在安全回合边界强制一次交接。正在处理批次时只登记请求，
   * 由run()在assistant自然结束后兑现；空闲时可立即开始。
   */
  requestContextHandoff(): boolean {
    if (!this.activeNow()) return false;
    if (this.truncatePromise || this.handoffRequested) return false;
    if (this.processingBatch) {
      this.handoffRequested = true;
      return true;
    }
    void this.handoffContext().catch((error) => {
      this.d.log.error('手动上下文交接失败', { err: error });
    });
    return true;
  }

  private async flushRequestedHandoff(generation: number): Promise<boolean> {
    if (!this.active(generation)) return false;
    if (!this.handoffRequested) return false;
    this.handoffRequested = false;
    await this.handoffContext();
    return this.active(generation);
  }

  /**
   * Persona.onHandoff 提供保留内容；事务期间停止投递，钩子注入项进入新 session 的首批。
   * 策略失败或返回内容越界时使用默认重建结果。
   */
  private originalEventOptions(): { currentRun: string; wasAdmitted: (cursor: number) => boolean } | null {
    if (!this.d.currentRun || !this.d.wasOriginalEventAdmitted) return null;
    return { currentRun: this.d.currentRun, wasAdmitted: this.d.wasOriginalEventAdmitted };
  }

  private filterOriginalEventTail(records: readonly ContextRecord[],
    originalRecords: readonly ContextRecord[] = records): ContextRecord[] {
    const options = this.originalEventOptions();
    return options ? filterOriginalEventRecords(records, this.d.store, options.currentRun, options.wasAdmitted,
      originalRecords) : [...records];
  }

  private checkOriginalEventTail(records: readonly ContextRecord[],
    originalRecords: readonly ContextRecord[]): string | null {
    const options = this.originalEventOptions();
    if (!options) return null;
    for (const record of records) {
      if (!originalEventClaim(record)) continue;
      const check = verifyOriginalEventRecord(record, records, this.d.store, options.currentRun,
        options.wasAdmitted, originalRecords);
      if (!check.ok) return check.reason;
    }
    return null;
  }

  private async performHandoff(generation: number): Promise<void> {
    if (!this.active(generation)) return;
    const { cfg, session, state, log, persona } = this.d;
    // 快照包含合成开头，继承它的 fork 保留相同请求前缀；clampTail 把它排除在持久上下文外。
    const rawSnapshot = this.outboundMessages();
    const snapshot = this.filterOriginalEventTail(rawSnapshot);
    const sessionId = this.mainTrack?.id ?? this.d.decl.id;
    const expectedGeneration = this.generationScope.lease().token;
    const candidateSnapshotId = `handoff:${digestText(JSON.stringify({ sessionId, expectedGeneration, snapshot: rawSnapshot }))}`;
    const generationEvidence = this.generationEvidenceReadonly(sessionId);
    // A Forget can land after bootstrap. Re-read the persisted dependency proofs before
    // the candidate is inspected so a still-current part carries current source refs.
    await this.recoverSourceDependencyProofs(snapshot, []);
    const verifyDependency: SourceDependencyVerifier = (span, text) => this.resolveSourceDependency(span, text);
    const canonicalizeSource = (source: SourceExposureRef) => this.d.persona.canonicalizeEvidenceSource?.(source) ?? null;
    const sourceEvidence = inspectContextEvidence(snapshot, { ignoreSystem: true, ignoreHead: true, generationEvidence, verifyDependency, canonicalizeSource });
    let finalEvidence = sourceEvidence;
    const inspectCandidate = (
      records: readonly ContextRecord[],
      sourceExcerpts: readonly ContextHandoffSourceExcerpt[] = [],
    ): ReturnType<typeof inspectContextEvidence> => {
      const original = new Map(rawSnapshot.flatMap(entry => entry.item.id ? [[entry.item.id, entry] as const] : []));
      const seen = new Set<string>();
      if (records.some(entry => {
        const id = entry.item.id ?? '';
        if (!id) return true;
        const source = original.get(id);
        if (seen.has(id) || !source || (JSON.stringify(source) !== JSON.stringify(entry) && !redactedRecord(source, entry))) return true;
        seen.add(id);
        return false;
      })) return {
        mappingState: 'missing', exposedSources: [],
        items: records.map(entry => ({ itemId: entry.item.id ?? '', disposition: 'unknown-derived-incomplete', mappingState: 'missing', exposedSources: [], spans: [] })),
      };
      const excerptRecords: ContextRecord[] = [];
      for (const excerpt of sourceExcerpts) {
        const sourceRecord = original.get(excerpt.sourceRecordId);
        const sourceText = sourceRecord ? itemText(sourceRecord.item) : '';
        const attachment = sourceRecord?.context.evidence?.find(value => JSON.stringify(value) === JSON.stringify(excerpt.attachment));
        const { start, end, digest } = excerpt.attachment.segment;
        if (!sourceRecord || !attachment || !Number.isInteger(start) || !Number.isInteger(end)
          || start < 0 || end <= start || end > sourceText.length || digestText(sourceText.slice(start, end)) !== digest) {
          return {
            mappingState: 'missing', exposedSources: [],
            items: records.map(entry => ({ itemId: entry.item.id ?? '', disposition: 'unknown-derived-incomplete', mappingState: 'missing', exposedSources: [], spans: [] })),
          };
        }
        const text = sourceText.slice(start, end);
        excerptRecords.push(message('user', text, { evidence: [{ ...attachment, segment: { ...attachment.segment, start: 0, end: text.length, digest } }] }));
      }
      return inspectContextEvidence([...records, ...excerptRecords], { generationEvidence, verifyDependency, canonicalizeSource });
    };
    const hasSourceAttachments = snapshot.some(entry => (entry.context.evidence?.length ?? 0) > 0);
    const generationCurrent = (): boolean => this.active(generation) && this.generationScope.isCurrent(expectedGeneration);
    const finish = (status: ContextHandoffOutcome['status'], reason?: string): void => {
      this.lastHandoffOutcome = { status, candidateSnapshotId, mappingState: finalEvidence.mappingState, ...(reason ? { reason } : {}) };
    };
    let prepared: PreparedContextHandoff | null = null;
    let preparedEvidence: ReturnType<typeof inspectContextEvidence> | null = null;
    const discard = (): void => {
      try { prepared?.discard?.(); }
      catch (error) { log.warn('handoff candidate discard failed', { err: error instanceof Error ? error.message : String(error) }); }
    };
    const before = this.estTokens();
    let result: ContextHandoffResult = { tail: null };
    if (persona.prepareHandoff) {
      try {
        prepared = await persona.prepareHandoff(snapshot, {
          hardTokens: this.d.context.hardTokens(), sessionId, expectedGeneration, candidateSnapshotId, sourceEvidence, inspectCandidate,
        });
      } catch (error) {
        log.error('上下文交接 prepare 失败', { err: error });
        finish('failed', 'prepare-failed');
        return;
      }
      if (!prepared?.result) {
        finish('failed', 'invalid-prepare-result');
        return;
      }
      result = prepared.result;
      if (prepared.candidate) {
        const candidate = prepared.candidate;
        const originalCandidateIssue = this.checkOriginalEventTail(candidate.records, rawSnapshot);
        if (originalCandidateIssue) {
          discard();
          log.warn('handoff blocked: candidate original-event identity is invalid', { reason: originalCandidateIssue });
          finish('blocked', `candidate-original-event-${originalCandidateIssue}`);
          return;
        }
        const evidence = inspectCandidate(candidate.records, candidate.sourceExcerpts);
        preparedEvidence = evidence;
        finalEvidence = evidence;
        const excerptsValid = (candidate.sourceExcerpts ?? []).every(excerpt => {
          const source = snapshot.find(entry => entry.item.id === excerpt.sourceRecordId);
          if (!source || !source.context.evidence?.some(value => JSON.stringify(value) === JSON.stringify(excerpt.attachment))) return false;
          const text = itemText(source.item);
          const { start, end } = excerpt.attachment.segment;
          return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= text.length
            && candidate.content.includes(text.slice(start, end));
        });
        // A part may declare a proper subset of the candidate sources only when a candidate
        // evidence span proves the exact text and the same subset. Union declarations keep the
        // existing behaviour; every candidate source must still be claimed by a part.
        const candidateShapeValid = (() => {
          if (candidate.snapshotId !== candidateSnapshotId
            || typeof candidate.content !== 'string'
            || !Array.isArray(candidate.injections)
            || !excerptsValid
            || candidate.content !== candidate.injections.map(injection => injection.text).join('\n')) return false;
          const claimed = new Map<string, SourceExposureRef>();
          for (const injection of candidate.injections) {
            const dependencies = injection.sourceDependencies;
            if (!dependencies || injection.text.length === 0) return false;
            if (dependencies.length === 0) {
              if (evidence.exposedSources.length > 0) return false;
              continue;
            }
            if (sameSourceSet(dependencies, evidence.exposedSources)) {
              for (const source of dependencies) claimed.set(sourceKey(source), source);
              continue;
            }
            if (!sourceSetContains(evidence.exposedSources, dependencies)) return false;
            const digest = digestText(injection.text);
            const proven = evidence.items.flatMap(item => item.spans).some(span =>
              span.mappingState === 'complete' && span.digest === digest
              && (span.origin === 'hindsight-source' || span.origin === 'generation-derived')
              && sameSourceSet(span.exposedSources, dependencies));
            if (!proven) return false;
            for (const source of dependencies) claimed.set(sourceKey(source), source);
          }
          return sameSourceSet([...claimed.values()], evidence.exposedSources);
        })();
        if (!candidateShapeValid || evidence.mappingState !== 'complete') {
          discard();
          log.warn('handoff blocked: candidate source coverage is incomplete', { mappingState: evidence.mappingState });
          finish('blocked', candidateShapeValid ? `candidate-source-mapping-${evidence.mappingState}` : 'candidate-coverage-invalid');
          return;
        }
      }
    } else if (hasSourceAttachments) {
      log.warn('handoff blocked: source-bearing context requires staged prepare');
      finish('blocked', 'prepareHandoff-required');
      return;
    } else {
      try {
        if (persona.onHandoff) result = await persona.onHandoff(snapshot, { hardTokens: this.d.context.hardTokens() });
      } catch (error) {
        log.error('上下文交接策略失败,继续机械重建', { err: error });
      }
    }
    if (!generationCurrent()) {
      discard();
      finish('stale', 'generation-changed-during-prepare');
      return;
    }

    // 策略执行后重建前缀，读取其可能更新的内容。
    let sysMsg: ContextRecord;
    try { sysMsg = await this.buildSystem(); }
    catch (error) {
      discard();
      log.error('handoff prefix build failed', { err: error });
      finish('failed', 'system-build-failed');
      return;
    }
    if (!generationCurrent()) {
      discard();
      finish('stale', 'generation-changed-during-build');
      return;
    }
    const newTail = this.clampTail(result, snapshot, [sysMsg, ...this.sessionHead()]);
    const safeNewTail = this.filterOriginalEventTail(newTail, rawSnapshot);
    const protectedHandoff = hasSourceAttachments || prepared?.protected === true;
    const retainedTail = safeNewTail.filter(record => !hasRole(record, 'system') && !record.context.head);
    const tailEvidence = inspectCandidate(retainedTail);
    if (tailEvidence.mappingState !== 'complete') {
      discard();
      finalEvidence = tailEvidence;
      log.warn('handoff blocked: retained context source mapping is incomplete', { mappingState: tailEvidence.mappingState });
      finish('blocked', `tail-source-mapping-${tailEvidence.mappingState}`);
      return;
    }
    if (preparedEvidence && !sourceSetContains(preparedEvidence.exposedSources, tailEvidence.exposedSources)) {
      discard();
      finish('blocked', 'retained-context-source-set-expanded');
      return;
    }
    if (protectedHandoff && !prepared?.candidate) {
      discard();
      finish('blocked', 'candidate-coverage-required');
      return;
    }
    if (!preparedEvidence && sourceEvidence.mappingState !== 'complete') {
      discard();
      finalEvidence = sourceEvidence;
      log.warn('handoff blocked: source mapping is incomplete', { mappingState: sourceEvidence.mappingState });
      finish('blocked', `source-mapping-${sourceEvidence.mappingState}`);
      return;
    }
    if (protectedHandoff && !prepared?.commitGuard) {
      discard();
      log.warn('handoff blocked: commit guard is missing');
      finish('blocked', 'commitGuard-required');
      return;
    }
    const injections = prepared?.injections ?? [];
    if (prepared?.candidate) {
      const matched = new Set<number>();
      let internalHandoffInjections = 0;
      const valid = injections.every(injection => {
        if (injection.sourceDependencies === undefined) return false;
        const index = prepared!.candidate!.injections.findIndex((expected, at) => !matched.has(at)
          && expected.origin === injection.origin && expected.kind === injection.kind
          && expected.text === injection.text && expected.sourceDependencies !== undefined
          && sameSourceSet(expected.sourceDependencies, injection.sourceDependencies!));
        if (index >= 0) { matched.add(index); return true; }
        if (injection.origin === 'internal' && injection.kind === 'handoff' && injection.sourceDependencies.length === 0) {
          internalHandoffInjections++;
          return internalHandoffInjections === 1;
        }
        return false;
      });
      if (!valid || internalHandoffInjections > 1 || matched.size !== prepared.candidate.injections.length) {
        discard();
        finish('blocked', 'candidate-injection-coverage-mismatch');
        return;
      }
    }
    if (prepared?.commitGuard) {
      let check: HandoffCommitCheck | Promise<HandoffCommitCheck>;
      try { check = prepared.commitGuard(); }
      catch (error) {
        discard();
        finish('failed', 'commitGuard-failed');
        log.error('handoff commit guard failed', { err: error });
        return;
      }
      if (check && typeof (check as unknown as Promise<HandoffCommitCheck>).then === 'function') {
        discard();
        finish('blocked', 'commitGuard-must-be-synchronous');
        return;
      }
      if (check.status !== 'allow') {
        discard();
        finish(check.status, check.reason ?? `commitGuard-${check.status}`);
        return;
      }
    }
    if (!generationCurrent()) {
      discard();
      finish('stale', 'generation-changed-before-commit');
      return;
    }
    const originalFinalIssue = this.checkOriginalEventTail([...snapshot, ...safeNewTail], rawSnapshot);
    if (originalFinalIssue) {
      discard();
      log.warn('handoff blocked: original-event identity changed before commit', { reason: originalFinalIssue });
      finish('blocked', `original-event-${originalFinalIssue}`);
      return;
    }
    if (prepared?.archiveOriginal) {
      try { session.archiveSnapshot(); }
      catch (error) {
        discard();
        log.error('handoff blocked: session archive failed', { err: error });
        finish('failed', 'session-archive-failed');
        return;
      }
      if (!generationCurrent()) {
        discard();
        finish('stale', 'generation-changed-after-archive');
        return;
      }
      let check: HandoffCommitCheck | undefined;
      try { check = prepared.commitGuard?.(); }
      catch (error) {
        discard();
        log.error('handoff commit guard failed after archive', { err: error });
        finish('failed', 'archive-commit-guard-failed');
        return;
      }
      if (!check || check.status !== 'allow') {
        discard();
        finish(check?.status ?? 'blocked', check?.reason ?? 'archive-commit-guard-missing');
        return;
      }
    }
    try { prepared?.commit?.(); }
    catch (error) {
      discard();
      log.error('handoff candidate commit failed', { err: error });
      finish('failed', 'candidate-commit-failed');
      return;
    }
    try { session.reset([sysMsg, ...safeNewTail]); }
    catch (error) {
      discard();
      log.error('handoff session commit failed', { err: error });
      finish('failed', 'session-commit-failed');
      return;
    }
    const handoffTrigger: TriggerMode | undefined =
      safeNewTail.length === 0 && this.forcedHandoffHard === null ? 'piggyback' : undefined;
    this.handoffInjectionsTrusted = !!prepared?.candidate;
    try {
      for (const injection of injections) {
        if (injection.origin === 'internal') this.injectInternal(injection.text, injection.kind, injection.evidence, injection.sourceDependencies, handoffTrigger);
        else this.injectExternal(injection.text, injection.kind, injection.evidence, injection.sourceDependencies, handoffTrigger);
      }
    } finally { this.handoffInjectionsTrusted = false; }
    for (const m of this.d.worlds.visible()) {
      try {
        if (prepared?.archiveOriginal) m.onSessionArchived?.();
        m.onHandoffEnded?.();
      } catch (e) {
        log.warn('World 交接钩子异常', { id: m.id, err: e });
      }
    }
    state.data.lastTruncateAt = nowIso(cfg.timezone);
    state.save();
    const summary = { beforeTokens: before, afterTokens: this.estTokens(), kept: newTail.length, dropped: Math.max(0, snapshot.length - newTail.length) };
    this.d.transcript?.boundary('handoff', summary);
    log.emit('info', '上下文交接完成', { event: 'handoff', data: summary });
    finish('committed');
  }

  /**
   * 修复保留内容的工具配对，并将新前缀与保留内容限制在 hardTokens 内。
   * null 从快照末尾重建；上限未知时仅修复配对。trim 表示候选内容允许超限后裁剪。
   */
  private clampTail(result: ContextHandoffResult, snapshot: ContextRecord[], prefix: readonly ContextRecord[]): ContextRecord[] {
    const { log, context } = this.d;
    const { tail } = result;
    const hard = context.hardTokens();
    const budget = hard === null ? null : Math.max(0, hard - context.estimateTokens(prefix));
    const estimate = (records: readonly ContextRecord[]): number => context.estimateTokens(records);
    if (tail === null) {
      let start = 0;
      while (start < snapshot.length && hasRole(snapshot[start], 'system')) start++;
      const candidate = snapshot.slice(start).filter((m) => !m.context.head);
      return budget === null ? fixPairing(candidate) : rebuildTail(candidate, budget, estimate);
    }
    // system 和合成开头不属于持久化的保留内容。
    const paired = fixPairing(tail.filter((m) => !hasRole(m, 'system') && !m.context.head));
    if (budget === null || estimate(paired) <= budget) return paired;
    // trim 表示允许 Core 从候选内容裁剪，无需报告策略越界。
    if (!result.trim) log.warn('交接策略返回的动态尾越过模型上下文上限,按机械默认裁剪', { budget });
    return rebuildTail(paired, budget, estimate);
  }

  /**
   * 清空主 session，重建 system 前缀并调用 Persona 开场钩子；事件库保留。
   * 正在处理批次时等到该批自然结束，不重置半轮 session；并发请求复用同一 Promise。
   */
  clearSession(): Promise<void> {
    const generation = this.generation;
    if (!this.active(generation)) return Promise.resolve();
    if (this.clearSessionPromise) return this.clearSessionPromise;
    let tracked: Promise<void>;
    tracked = this.safeBoundary()
      .then(() => this.enqueueMaintenance(() => this.performClearSession(generation), generation))
      .finally(() => {
        if (this.clearSessionPromise === tracked) this.clearSessionPromise = null;
      });
    this.clearSessionPromise = tracked;
    return tracked;
  }

  private async performClearSession(generation: number): Promise<void> {
    const { session, log } = this.d;
    const sysMsg = await this.buildSystem();
    if (!this.active(generation)) return;
    const archived = session.records.length > 0;
    if (archived) session.archiveSnapshot();
    if (!this.active(generation)) return;
    session.reset([sysMsg]);
    if (archived) {
      for (const world of this.d.worlds.visible()) {
        try { world.onSessionArchived?.(); } catch (error) {
          log.warn('World session archive notification failed', { id: world.id, err: error });
        }
      }
    }
    this.d.transcript?.boundary('clear', { archived });
    this.finishTurn();
    this.pushOpening('cleared');
    log.emit('warn', 'session已清空重开', { event: 'session-cleared' });
  }

  /**
   * 通过 Persona.systemSegments 和 World 环境模板重建 system 前缀。
   * 只替换 system 消息，保留既有 user、assistant 和工具记录。
   */
  reloadSystemPrefix(): Promise<void> {
    const generation = this.generation;
    if (!this.active(generation)) return Promise.resolve();
    if (this.prefixReloadPromise) return this.prefixReloadPromise;
    let tracked: Promise<void>;
    tracked = this.safeBoundary()
      .then(() => this.enqueueMaintenance(() => this.performSystemPrefixReload(generation), generation))
      .finally(() => {
        if (this.prefixReloadPromise === tracked) this.prefixReloadPromise = null;
      });
    this.prefixReloadPromise = tracked;
    return tracked;
  }

  /** 空闲时立即；正在处理批次时等 run() 在批末释放，或 stop() 释放。 */
  private safeBoundary(): Promise<void> {
    if (!this.processingBatch) return Promise.resolve();
    return new Promise<void>((resolve) => { this.releaseAtBoundary.push(resolve); });
  }

  private releaseBoundary(): void {
    const waiting = this.releaseAtBoundary;
    this.releaseAtBoundary = [];
    for (const release of waiting) release();
  }

  private async flushBoundaryMaintenance(): Promise<boolean> {
    if (this.releaseAtBoundary.length === 0) return false;
    this.releaseBoundary();
    await Promise.all([this.prefixReloadPromise, this.clearSessionPromise]);
    return true;
  }

  private async performSystemPrefixReload(generation: number): Promise<void> {
    const { session, log } = this.d;
    const sysMsg = await this.buildSystem();
    if (!this.active(generation)) return;
    const snapshot = [...session.records];
    let tailStart = 0;
    while (tailStart < snapshot.length && hasRole(snapshot[tailStart], 'system')) tailStart++;
    session.reset([sysMsg, ...snapshot.slice(tailStart)]);
    this.d.transcript?.boundary('prefix-reload', { keptMessages: snapshot.length - tailStart });
    log.emit('warn', '当前session系统前缀已重载', { event: 'prefix-reload', data: { keptMessages: snapshot.length - tailStart } });
  }

  /** 每次已发出的 HTTP 尝试均记账；未报告的 token 维度保留为未知。 */
  private recordFailedUsage(error: unknown, prefixHash?: string): void {
    if (error instanceof GenerationError) this.mainTrack?.recordAttempts(error.attempts, undefined, { prefixHash });
  }

  /** 记录失败时刻与连续失败起点，并持久化。告警带上触发它的那次失败。 */
  private noteStalled(last: { err: unknown; status?: number; body?: string }): void {
    const now = Date.now();
    if (this.stallSince === 0) this.stallSince = now;
    this.stallAt.push(now);
    this.pruneStalls(now);
    this.d.state.save();
    // 同一串连续失败达到阈值时仅告警一次，不改变重试策略。
    if (!this.stallAlarmActive && this.stallSince !== 0) {
      const count = this.stallAt.filter((t) => t >= this.stallSince).length;
      if (count >= STALL_ALERT_THRESHOLD) {
        this.stallAlarmActive = true;
        this.d.log.error(
          `[告警] LLM 连续失败 ${count} 次；请检查请求错误与上游状态`,
          {
            count,
            since: new Date(this.stallSince).toISOString(),
            threshold: STALL_ALERT_THRESHOLD,
            ...last,
          },
        );
      }
    }
  }

  /** 清除窗口外的失败时刻；窗口内已无失败记录时同时清除连续失败起点。 */
  private pruneStalls(now = Date.now()): boolean {
    const stall = this.d.state.data.llmStall;
    const cutoff = now - STALL_WINDOW_MS;
    const before = stall.at.length;
    while (stall.at.length > 0 && stall.at[0] < cutoff) stall.at.shift();
    const cleared = stall.at.length === 0 && stall.since !== 0;
    if (cleared) stall.since = 0;
    return before !== stall.at.length || cleared;
  }

  /**
   * 首次成功后将连续失败次数与时长交给 Persona.onStallsRecovered，并清除起点。
   * 未提供钩子或未返回正文时不注入恢复通知。
   */
  private noteStallsRecovered(): void {
    this.pruneStalls();
    if (this.stallSince === 0) {
      // 失败记录超出窗口时解除现有告警。
      if (this.stallAlarmActive) {
        this.stallAlarmActive = false;
        this.d.log.warn('[解除] LLM 连败告警解除:失败串已超出统计窗口');
      }
      return;
    }
    const count = this.stallAt.filter((t) => t >= this.stallSince).length;
    const quietMs = Date.now() - this.stallSince;
    this.stallSince = 0;
    this.d.state.save();
    if (this.stallAlarmActive) {
      this.stallAlarmActive = false;
      this.d.log.warn('[解除] LLM 连败告警解除:调用已恢复成功', { count, quietMs });
    }
    const notice = this.d.persona.onStallsRecovered?.({ count, quietMs });
    if (!notice) return;
    const text = typeof notice === 'string' ? notice : notice.text;
    if (!text) return;
    const sourceMapSpans = typeof notice === 'string' ? undefined : notice.sourceMapSpans;
    this.d.bus.push(this.internalItem('core', 'core.stall', text, undefined, undefined, false, sourceMapSpans));
  }

  /** 水位积压扫描:该进上下文却还没投递的外部事件计数与最老一条(巡查与状态面共用)。 */
  private watermarkBacklog(): { behind: number; oldest: EventEnvelope | null } {
    const { state, store } = this.d;
    const latest = store.latestCursor();
    let behind = 0;
    let oldest: EventEnvelope | null = null;
    for (let c = state.data.lastDeliveredCursor + 1; c <= latest; c++) {
      const e = store.get(c);
      if (!e) continue;
      if (e.origin !== 'external' || e.contextDelivery === 'archive-only') continue;
      behind++;
      if (!oldest) oldest = e;
    }
    return { behind, oldest };
  }

  /**
   * 最老的待投递外部事件等待超过 WATERMARK_STALL_MS 时报告 error，不自动修复。
   * 人工暂停或投递 gate 生效时不告警；仅含内部事件或 archive-only 原文的积压不触发该告警。等待 projector 的原文仍须由连续水位规则保护。
   * 公开入口供巡查、测试与 WebUI 调用。
   */
  auditDeliveryWatermark(): void {
    if (!this.activeNow()) return;
    const { bus, state, store, log } = this.d;
    const watermark = state.data.lastDeliveredCursor;
    if (bus.isPaused() || bus.isDeliveryBlocked()) return;

    const latest = store.latestCursor();
    const { behind, oldest } = this.watermarkBacklog();
    const stalledForMs = oldest ? Date.now() - Date.parse(oldest.ts) : 0;

    if (oldest === null || !(stalledForMs > WATERMARK_STALL_MS)) {
      if (this.watermarkStallAt >= 0 && this.watermarkStallAt !== watermark) {
        log.warn('投递水位停滞已解除:水位又开始推进了', {
          stalledAtCursor: this.watermarkStallAt,
          lastDeliveredCursor: watermark,
          caughtUp: watermark - this.watermarkStallAt,
        });
        this.watermarkStallAt = -1;
      }
      return;
    }
    // 同一水位按退避表重报告警，并带上落后增量。
    if (this.watermarkStallAt === watermark) {
      const idx = this.watermarkStallReports - 1;
      if (idx >= WATERMARK_RESTATE_MS.length) return;
      const sinceFirstReportMs = Date.now() - this.watermarkStallSince;
      if (sinceFirstReportMs < WATERMARK_RESTATE_MS[idx]) return;
      this.watermarkStallReports++;
      log.error('投递水位仍在停滞:同一水位持续未推进', {
        behind,
        behindDelta: behind - this.watermarkStallBehind,
        sinceFirstReportMs,
        stalledForMs,
        lastDeliveredCursor: watermark,
        latestCursor: latest,
        report: this.watermarkStallReports,
      });
      return;
    }
    this.watermarkStallAt = watermark;
    this.watermarkStallSince = Date.now();
    this.watermarkStallBehind = behind;
    this.watermarkStallReports = 1;
    log.error('投递水位停滞:有该进上下文的外部事件长时间没被投递,水位没有推进', {
      behind,
      stalledForMs,
      thresholdMs: WATERMARK_STALL_MS,
      lastDeliveredCursor: watermark,
      latestCursor: latest,
      oldestCursor: oldest.cursor,
      oldestTs: oldest.ts,
      oldestSource: oldest.source,
      oldestText: oldest.text.slice(0, 200),
    });
  }

  /** 查询最近 withinMs 毫秒内的模型失败次数。 */
  llmStalls(withinMs: number): number {
    const from = Date.now() - Math.max(0, withinMs);
    return this.stallAt.filter((t) => t >= from).length;
  }

  /** 注入 Persona 提供的内部文本。onDelivery 完成前加入当前批，其余时刻进入总线。 */
  injectInternal(text: string, kind = 'notice', evidence?: EvidenceAttachment[], sourceDependencies?: SourceExposureRef[], trigger?: TriggerMode): void {
    if (!this.activeNow()) return;
    const dependencies = sourceDependencies ?? (this.deliveryCollector ? this.deliveryDependencies ?? undefined : undefined);
    const trusted = this.handoffInjectionsTrusted || (sourceDependencies === undefined && !!this.deliveryCollector && this.deliveryDependencies !== null);
    // Every internal line is written by the Persona/Host, not by an outside person. When it has no
    // source dependency and no delivery proof, it still needs an exact Host span or the evidence
    // gate blocks the next request (the session opening and the delivery count are the common ones).
    // Host-written internal lines are core-generated even when the delivery carries source
    // references. Keep the exact Host span persisted; sourceDependencySpans still have to be
    // verified when they name a source, so this does not relax the gate.
    const hostSpan: SourceMapSpan[] | undefined = text
      ? [{ start: 0, end: text.length, digest: digestText(text), origin: 'core-generated' }]
      : undefined;
    const item = this.internalItem('persona', kind, text, evidence, dependencies, trusted, hostSpan);
    if (this.deliveryCollector) {
      this.deliveryCollector.push(item.event);
      return;
    }
    this.d.bus.push(item, trigger ? { trigger } : undefined);
  }

  /** 注入 Persona 提供的外部正文；source=persona、origin=external，按 eventDelivery 投递。 */
  injectExternal(text: string, kind = 'note', evidence?: EvidenceAttachment[], sourceDependencies?: SourceExposureRef[], trigger?: TriggerMode): void {
    if (!this.activeNow()) return;
    const { store, cfg } = this.d;
    const dependencies = sourceDependencies ?? (this.deliveryCollector ? this.deliveryDependencies ?? undefined : undefined);
    const trusted = this.handoffInjectionsTrusted || (sourceDependencies === undefined && !!this.deliveryCollector && this.deliveryDependencies !== null);
    const event = store.append({
      type: kind,
      ts: nowIso(cfg.timezone),
      source: 'persona',
      origin: 'external',
      contextDelivery: 'deliver',
      text,
      ...(evidence?.length ? { evidence } : {}),
      ...(dependencies !== undefined ? { sourceDependencies: this.dependencyProof(text, dependencies, trusted) } : {}),
      // A handoff note is rendered by the Host, not an external user message and not original
      // Memory. Its text is covered as Host text; the original source dependencies stay attached.
      ...((this.handoffInjectionsTrusted || kind === 'handoff-note') && text
        ? { sourceMapSpans: [{ start: 0, end: text.length, digest: digestText(text), origin: 'core-generated' as const }] }
        : {}),
    });
    if (this.deliveryCollector) this.deliveryCollector.push(event);
    else this.d.bus.push({ event }, trigger ? { trigger } : undefined);
  }

  /** 内部项在投递时渲染并归档；投递正文与归档正文一致。 */
  injectDeferred(kind: string, render: () => DeferredRendered | null | Promise<DeferredRendered | null>): void {
    if (!this.activeNow()) return;
    this.d.bus.push({ deferred: { type: kind, source: 'persona', origin: 'internal', render } });
  }

  /**
   * 内部项与外部事件共用事件库和游标，origin 标记为 internal；调用方决定投递时机。
   * source 记录生产方。
   */
  private internalItem(
    source: string,
    type: string,
    text: string,
    evidence?: EvidenceAttachment[],
    sourceDependencies?: SourceExposureRef[],
    trusted = false,
    sourceMapSpans?: SourceMapSpan[],
  ): WakeItem & { event: EventEnvelope } {
    const { store, cfg } = this.d;
    const event = store.append({
      type,
      ts: nowIso(cfg.timezone),
      source,
      origin: 'internal',
      text,
      ...(evidence?.length ? { evidence } : {}),
      ...(sourceDependencies !== undefined ? { sourceDependencies: this.dependencyProof(text, sourceDependencies, trusted) } : {}),
      ...(sourceMapSpans !== undefined ? { sourceMapSpans } : {}),
    });
    return { event };
  }

  private dependencyProof(text: string, sources: SourceExposureRef[], trusted: boolean): SourceDependencyProof {
    const contentDigest = digestText(text);
    if (!trusted) return { contentDigest, exposedSources: sources };
    const proofId = crypto.randomUUID();
    const persistedSources = structuredClone(sources);
    this.dependencyProofs.set(proofId, { digest: contentDigest, persistedSources,
      currentSources: structuredClone(persistedSources) });
    if (this.dependencyProofs.size > 4096) this.dependencyProofs.delete(this.dependencyProofs.keys().next().value!);
    return { contentDigest, exposedSources: sources, proofId };
  }

  resolveSourceDependency(span: SourceDependencySpan, text: string): readonly SourceExposureRef[] | null {
    const proof = span.proofId && this.dependencyProofs.get(span.proofId);
    if (!proof || proof.digest !== span.digest || digestText(text) !== proof.digest
      || !sameSourceSet(proof.persistedSources, span.exposedSources)) return null;
    return structuredClone(proof.currentSources);
  }

  verifySourceDependency(span: SourceDependencySpan, text: string): boolean {
    return this.resolveSourceDependency(span, text) !== null;
  }

  /** 当前工具 schema，供模型与 WebUI 使用；run() 前为空。tags 保留声明方的分类。 */
  getToolSchemas(): Array<ToolSchema & { tags: readonly ToolTag[] }> {
    return this.toolDefs.map(({ name, description, parameters, tags }) => ({
      name, description, parameters, tags,
    }));
  }

  handoffOutcome(): ContextHandoffOutcome | null {
    return this.lastHandoffOutcome ? structuredClone(this.lastHandoffOutcome) : null;
  }

  getStatus(): LoopStatus {
    return {
      running: this.running,
      truncating: this.truncatePromise !== null || this.handoffRequested,
      messageCount: this.d.session.records.length,
      estTokens: this.estTokens(),
      context: {
        hardTokens: this.d.context.hardTokens(),
        countedTokens: this.countedTokens(),
        keepPastThinking: this.d.cfg.context.keepPastThinking,
      },
      batchesHandled: this.batchesHandled,
      roundsLastBatch: this.roundsLastBatch,
      lastTruncateAt: this.d.state.data.lastTruncateAt,
      paused: this.d.bus.isPaused(),
      scheduleBlocked: this.d.bus.isDeliveryBlocked(),
      lastUsage: this.lastUsage,
      lastDeliveredCursor: this.d.state.data.lastDeliveredCursor,
      behind: this.watermarkBacklog().behind,
      phase: this.phase,
    };
  }

  stop(): void {
    if (this.stopped) return;
    this.running = false;
    this.stopped = true;
    this.generation++;
    if (this.watermarkAudit) clearInterval(this.watermarkAudit);
    this.watermarkAudit = null;
    this.completePendingToolCallsForShutdown();
    this.backoffWake?.();
    if (!this.shutdown.signal.aborted) this.shutdown.abort(new Error(ABORT_SHUTDOWN));
    this.handoffRequested = false;
    this.releaseBoundary();
    this.stopFn?.();
    const round = this.currentRound;
    if (round && !round.controller.signal.aborted) {
      round.abortReason = 'shutdown';
      round.controller.abort(new Error(ABORT_SHUTDOWN));
    }
  }

  /** 主循环已退出或 drain 超时；阻止迟到异步链继续写 session、工具账或结束钩子。 */
  seal(): void {
    this.sealed = true;
  }

  /** stop 的同步边界闭合已经落库的工具调用；异步 handler 的迟到结果一律丢弃。 */
  private completePendingToolCallsForShutdown(): void {
    const failed: string[] = [];
    for (const callId of this.pendingToolCalls) {
      try {
        // The Host wrote this marker, so it is complete evidence on its own: without a span the
        // next request after a restart would be blocked for text the Host itself rendered.
        this.d.session.append(functionResult(callId, SHUTDOWN_INTERRUPTED, {
          sourceMapSpans: [{ start: 0, end: SHUTDOWN_INTERRUPTED.length, digest: digestText(SHUTDOWN_INTERRUPTED), origin: 'core-generated' }],
        }));
      } catch {
        failed.push(callId);
      }
    }
    this.pendingToolCalls.clear();
    if (failed.length > 0) {
      this.d.log.error('关机时工具调用配对记录写入失败', { callIds: failed });
    }
  }
}

/** 工具参数解析:非法 JSON 返回 null(两条执行路径共用,回执措辞由调用方给) */
function parseToolArgs(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 普通执行与流式提前执行共用工具处理及日志记录；异常和违反返回契约的值转换为失败回执。
 * started 在 handler 开始时登记调用，返回的函数在回执确定时调用。
 */
function runToolHandler(
  def: ToolDef,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
  callId: string,
  role: string,
  log: Logger,
  toolLog?: ToolCallLog,
  canRecord: () => boolean = () => true,
  mod?: string,
  interrupt?: AbortSignal,
  started?: (name: string) => () => void,
  trackWork: <T>(work: Promise<T>, interruptible: boolean) => Promise<T> = work => work,
  canStart: () => boolean = canRecord,
  admitOutcome?: (original: ToolOutcome, forwarded: ToolOutcome) => void,
  markCoreGenerated?: (outcome: ToolOutcome) => void,
): Promise<ToolOutcome> {
  const startedAt = Date.now();
  const shutdownSignal = ctx.shutdownSignal ?? ctx.signal;
  const signals = def.interruptible
    ? [shutdownSignal, interrupt, ctx.generationSignal]
      .filter((value): value is AbortSignal => value !== undefined)
    : shutdownSignal ? [shutdownSignal] : [];
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  let finished: (() => void) | undefined;
  let invoked = false;
  let coreSynthesized = false;
  const result = withAnchors({ call: callId }, () => Promise.resolve()
    .then(() => {
      if (!canRecord() || !canStart()) {
        coreSynthesized = true;
        return { text: NOT_EXECUTED_LOOP_STOPPED };
      }
      invoked = true;
      finished = started?.(def.name);
      return def.handler(args, { ...ctx, callId, signal });
    })
    .then((out): ToolOutcome => {
      if (typeof out === 'string') return { text: out };
      // 扩展的 handler 不受类型检查约束，返回值在这里校验
      if (typeof out === 'object' && out !== null && typeof out.text === 'string') return out;
      const got = typeof out === 'object' && out !== null ? 'an object without a string text' : String(out);
      log.error('工具返回值违反契约,按失败回执处理', { tool: def.name, ...(mod ? { mod } : {}), got });
      coreSynthesized = true;
      return { text: toolFailedBadReturn(def.name, got), failed: true };
    })
    .catch((e: unknown): ToolOutcome => {
      coreSynthesized = true;
      return {
        text: toolFailed(e instanceof Error ? e.message : String(e)),
        failed: true,
      };
    })
    .finally(() => finished?.())
    .then((out): ToolOutcome => {
      if (!def.interruptible || !interrupt?.aborted) return out;
      const suffix = `\n${INTERRUPTED_WHILE_RUNNING}`;
      const nextText = `${out.text}${suffix}`;
      const nextSpans = out.sourceMapSpans?.length
        ? [
            ...out.sourceMapSpans,
            { start: out.text.length, end: nextText.length, digest: digestText(suffix), origin: 'core-generated' as const },
          ]
        : out.sourceMapSpans;
      return { ...out, text: nextText, ...(nextSpans ? { sourceMapSpans: nextSpans } : {}) };
    })
    .then((out): ToolOutcome => {
      if (!canRecord() || !invoked) {
        if (coreSynthesized) markCoreGenerated?.(out);
        return out;
      }
      const retain = canStart();
      if (!retain) coreSynthesized = true;
      const safeOutcome = retain ? out : { text: SOURCE_INVALID_OUTCOME };
      const entry = recordToolCall(toolLog, role, def.name, retain ? args : null, startedAt, safeOutcome, mod);
      const forwarded = { ...safeOutcome, receiptRef: toolReceiptRef(entry) };
      if (coreSynthesized) markCoreGenerated?.(forwarded);
      else if (retain) admitOutcome?.(out, forwarded);
      return forwarded;
    }));
  return trackWork(result, def.interruptible === true);
}

/**
 * 工具调用在流中闭合后可提前执行，闭合顺序由协议层保证。
 * barrierAfter 阻止后续调用提前执行；其后调用在响应结束时记为未执行。
 * 结果按 call id 暂存，rounds() 按消息顺序取回配对；无效 JSON 留待常规路径生成错误回执。
 */
class EagerDispatch {
  private readonly ready = new Map<number, import('../protocol/open-responses/index.ts').OutputItem>();
  private readonly results = new Map<string, Promise<ToolOutcome>>();
  private chain: Promise<void> = Promise.resolve();
  private barrierHit = false;
  private nextIndex = 0;
  constructor(
    private readonly defs: () => ToolDef[],
    private readonly ctx: ToolCallContext,
    private readonly log: Logger,
    private readonly role: string,
    private readonly toolLog?: ToolCallLog,
    private readonly active: () => boolean = () => true,
    private readonly owner: (name: string) => string | undefined = () => undefined,
    private readonly interrupt?: AbortSignal,
    /** 轮到执行时返回未执行标记则跳过该调用。 */
    private readonly skip: () => string | null = () => null,
    private readonly started?: (name: string) => () => void,
    private readonly trackWork: <T>(work: Promise<T>, interruptible: boolean) => Promise<T> = work => work,
    private readonly canStart: () => boolean = this.active,
  ) {}


  onEvent(event: StreamEvent): void {
    if (!this.active() || !this.canStart()) return;
    if (event.type === 'response.created') { this.ready.clear(); this.nextIndex = 0; return; }
    if (event.type !== 'response.output_item.done' || !event.item) return;
    this.ready.set(event.output_index, event.item);
    while (this.ready.has(this.nextIndex)) {
      const item = this.ready.get(this.nextIndex)!;
      this.ready.delete(this.nextIndex++);
      if (item.type !== 'function_call') continue;
      if (item.status !== 'completed') { this.barrierHit = true; continue; }
      this.dispatch({ id: item.call_id, name: item.name, args: item.arguments });
    }
  }

  private dispatch(call: { id: string; name: string; args: string }): void {
    if (!this.active() || !this.canStart() || this.skip() !== null) return;
    if (this.barrierHit) return;
    // 保留帧调用不执行，也不写入 session。
    if (RESERVED_FRAME_NAMES.has(call.name)) return;
    if (!call.id) {
      // 上游没给 call id 时无法在消息落定后配对(空串键会互相覆盖);
      // 跳过提前派发,落回消息落定后的执行路径
      this.log.warn('tool_call 缺 id,跳过提前派发', { name: call.name });
      return;
    }
    const def = this.defs().find((t) => t.name === call.name);
    if (!def) return;
    // 屏障工具自身可提前执行，后续调用不能提前执行。
    if (def.barrierAfter) this.barrierHit = true;
    const args = parseToolArgs(call.args);
    if (args === null) return; // 落回非流式路径的"arguments are not valid JSON"回执
    // handler 按调用顺序串行执行。
    const run = this.chain.then(() => {
      const skipped = this.active() && this.canStart() ? this.skip() : NOT_EXECUTED_LOOP_STOPPED;
      return skipped === null
        ? runToolHandler(def, args, this.ctx, call.id, this.role, this.log, this.toolLog, this.active, this.owner(def.name), this.interrupt, this.started, this.trackWork, this.canStart)
        : { text: skipped };
    });
    this.chain = run.then(() => undefined);
    this.results.set(call.id, run);
  }

  has(callId: string): boolean {
    return this.results.has(callId);
  }

  /** 取走某次调用的执行结果;没提前派发过返回 undefined(一次性,防重复配对) */
  take(callId: string): Promise<ToolOutcome> | undefined {
    const p = this.results.get(callId);
    this.results.delete(callId);
    return p;
  }
}
