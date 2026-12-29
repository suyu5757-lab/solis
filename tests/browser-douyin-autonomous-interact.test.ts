import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolCallContext, ToolOutcome, WorldHost } from 'cortico/core/types.ts';
import type { BrowserTransport } from '../core/browser/bridge.ts';
import {
  BROWSER_PERMISSIONS_DEFAULTS,
  SELF_TIME_DEFAULTS,
  WATCH_FRAMES_DEFAULT,
  WATCH_FRAMES_MAX,
  readBrowserPermissions,
} from '../core/browser/config.ts';
import { commentReplyConfirmed, submissionStatus } from '../core/browser/submission-status.ts';
import { BROWSER_TOOL_DECLS } from '../core/browser/tools.ts';
import type { ApprovalAnswer } from '../core/browser/world.ts';
import { BrowserWorld } from '../core/browser/world.ts';
import { withBoundedWorldToolReceipts } from '../core/bootstrap/llm-failover.ts';
import { browserDefinition } from '../core/browser/definition.ts';

const DY_VIDEO_URL = ['https:/', 'www.douyin.com', 'video', '74000001'].join('/');
const DY_USER = ['https:/', 'www.douyin.com', 'user'].join('/');

type Page = {
  url: string;
  title: string;
  header: string;
  content: string;
  footer: string;
  video: null;
  elements: Array<{ id: number; label: string; pressed?: boolean }>;
  current: {
    url: string;
    title: string;
    itemId?: string;
    authorRef?: string;
    authorLabel?: string;
    contentSnippet?: string;
    containerIdentity?: string;
    playing?: boolean;
    observedAt?: number;
  } | null;
  account: { ref: string; label: string } | null;
  snapshotId: string;
  statusMessages?: string[];
};

const makePage = (overrides: Partial<Page> = {}): Page => ({
  url: DY_VIDEO_URL,
  title: '抖音 - 咖啡拉花教学',
  header: '',
  content: '*[2]<textarea placeholder=善语结善缘 />\n*[3]<button >发送 />\n*[4]<button >点赞 />\n*[5]<button >收藏 />\n*[6]<button >关注 />\n*[7]<button >私信 />\n*[8]<button >已赞 />',
  footer: '',
  video: null,
  elements: [
    { id: 2, label: '' },
    { id: 3, label: '发送' },
    { id: 4, label: '点赞', pressed: false },
    { id: 5, label: '收藏', pressed: false },
    { id: 6, label: '关注', pressed: false },
    { id: 7, label: '私信' },
    { id: 8, label: '已赞', pressed: true },
  ],
  current: {
    url: DY_VIDEO_URL,
    title: '咖啡拉花教学',
    itemId: '74000001',
    authorRef: `${DY_USER}/author-99`,
    authorLabel: '阿飞',
    contentSnippet: '咖啡拉花教学',
    containerIdentity: 'article:video-card:74000001:article',
    playing: true,
    observedAt: Date.now(),
  },
  account: { ref: `${DY_USER}/self-account-1`, label: '肥鱼本鱼' },
  snapshotId: 'snap-1',
  statusMessages: [],
  ...overrides,
});

const mkEl = (id: number, label: string, extra: Record<string, unknown> = {}) => ({
  id,
  tag: id === 2 ? 'textarea' : 'button',
  text: label,
  label,
  type: '',
  placeholder: id === 2 ? '善语结善缘' : '',
  aria: label,
  title: '',
  role: id === 2 ? 'textbox' : 'button',
  snapshotId: 'snap-1',
  href: '',
  disabled: false,
  visible: true,
  ...extra,
});

class FakeDouyinBridge implements BrowserTransport {
  readonly calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  state = makePage();
  elementsById: Record<number, Record<string, unknown>> = {
    2: mkEl(2, ''),
    3: mkEl(3, '发送'),
    4: mkEl(4, '点赞', { pressed: false }),
    5: mkEl(5, '收藏', { pressed: false }),
    6: mkEl(6, '关注', { pressed: false }),
    7: mkEl(7, '私信'),
    8: mkEl(8, '已赞', { pressed: true }),
  };
  draft = '';
  clickStatusMessages: string[] = [];
  clickSucceedsToggle = true;
  clickRefuseMessage: string | null = null;
  pressStatusMessages: string[] = ['评论成功'];
  appendDraftOnPress = false;

  async call(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ op, args });
    if (op === 'element') return this.elementsById[Number(args.index)] ?? null;
    if (op === 'active') return this.elementsById[2];
    if (op === 'draft') return this.draft;
    if (op === 'open' || op === 'read') return this.state;
    if (op === 'scroll') return { state: this.state };
    if (op === 'input') {
      this.draft = String(args.text ?? '');
      return { answer: { success: true }, state: this.state };
    }
    if (op === 'click') {
      if (this.clickRefuseMessage) {
        return { answer: { success: false, message: this.clickRefuseMessage }, state: this.state };
      }
      const idx = Number(args.index);
      if (idx === 3) {
        this.draft = '';
        this.state = { ...this.state, statusMessages: this.pressStatusMessages };
      } else if (this.clickSucceedsToggle && (idx === 4 || idx === 5 || idx === 6)) {
        const nextLabel = idx === 4 ? '已赞' : idx === 5 ? '已收藏' : '已关注';
        this.state = {
          ...this.state,
          elements: this.state.elements.map((el) => (el.id === idx ? { ...el, label: nextLabel, pressed: true } : el)),
          statusMessages: this.clickStatusMessages,
        };
      } else if (this.clickStatusMessages.length > 0) {
        this.state = { ...this.state, statusMessages: this.clickStatusMessages };
      }
      return { answer: { success: true }, state: this.state };
    }
    if (op === 'press') {
      if (args.key === 'Enter') {
        const posted = this.draft;
        this.draft = '';
        this.state = {
          ...this.state,
          content: this.appendDraftOnPress && posted ? `${this.state.content}\n刚刚 ${posted}` : this.state.content,
          statusMessages: this.pressStatusMessages,
        };
      }
      return { answer: { success: true }, state: this.state };
    }
    return this.state;
  }

  onEvent(): () => void {
    return () => {};
  }
}

const makeHost = () =>
  ({
    modelFacts: { accepts: () => true },
    pushEvent: async (event: Record<string, unknown>) => ({
      ...event,
      cursor: 1,
      origin: 'external',
      contextDelivery: 'deliver',
    }),
  }) as unknown as WorldHost;

const runTool = async (world: BrowserWorld, name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
  const tool = world.tools().find((t) => t.name === name)!;
  const out = await tool.handler(args, {} as ToolCallContext);
  return typeof out === 'string' ? { text: out } : out;
};

async function setupWorld(opts: {
  douyinAutonomousInteract?: boolean;
  douyinDirectPublish?: boolean;
  douyinDirectPublishAccountRef?: string;
  ask?: (q: string, choices: [string, string]) => Promise<ApprovalAnswer>;
  bridge?: FakeDouyinBridge;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'coo-dy-interact-'));
  const bridge = opts.bridge ?? new FakeDouyinBridge();
  const taskJournalFile = join(dir, 'task-actions.json');
  const world = new BrowserWorld({
    bridge,
    selfTime: () => ({
      ...SELF_TIME_DEFAULTS,
      enabled: true,
      actions: true,
      douyinDirectPublish: opts.douyinDirectPublish ?? true,
      douyinAutonomousInteract: opts.douyinAutonomousInteract ?? true,
      douyinDirectPublishAccountRef: opts.douyinDirectPublishAccountRef ?? '',
    }),
    modelLanguage: () => 'zh',
    language: () => 'zh',
    timezone: 'Asia/Shanghai',
    ask: opts.ask ?? (async () => 'no'),
    journalFile: join(dir, 'actions.json'),
    taskJournalFile,
    replyJournalFile: join(dir, 'replies.json'),
  });
  await world.start(makeHost());
  await runTool(world, 'browser_open', { url: DY_VIDEO_URL });
  return { world, bridge, taskJournalFile, dir };
}

describe('M1: Douyin autonomous interact, watch limits & circuit-breaker', () => {
  it('defaults douyinAutonomousInteract to true and falls back to douyinDirectPublish', () => {
    expect(BROWSER_PERMISSIONS_DEFAULTS.douyinAutonomousInteract).toBe(true);
    expect(readBrowserPermissions({}).douyinAutonomousInteract).toBe(true);
    expect(readBrowserPermissions({ permissions: { browser: { douyinDirectPublish: false } } }).douyinAutonomousInteract).toBe(false);
    expect(readBrowserPermissions({ permissions: { browser: { douyinDirectPublish: false, douyinAutonomousInteract: true } } }).douyinAutonomousInteract).toBe(true);
  });

  it('sets WATCH_FRAMES_DEFAULT=5 and WATCH_FRAMES_MAX=10 in sync with browser_watch schema', () => {
    expect(WATCH_FRAMES_DEFAULT).toBe(5);
    expect(WATCH_FRAMES_MAX).toBe(10);
    const watchDecl = BROWSER_TOOL_DECLS.find((d) => d.name === 'browser_watch');
    const framesProp = (watchDecl?.parameters as { properties?: { frames?: { description?: string; maximum?: number } } })?.properties?.frames;
    expect(String(framesProp?.description ?? '')).toContain('5');
    expect(framesProp?.maximum).toBe(10);
  });

  it('recognizes top-level comment confirmations without weakening strict reply confirmation', () => {
    expect(submissionStatus(['评论成功'])).toBe('submitted');
    expect(submissionStatus(['已发送'])).toBe('submitted');
    expect(submissionStatus(['提交成功'])).toBe('submitted');
    expect(commentReplyConfirmed(['回复成功'])).toBe(true);
    expect(commentReplyConfirmed(['已发送'])).toBe(false);
  });

  it('executes like and top-level comment without popups and writes ActionReceiptLedger', async () => {
    let askCount = 0;
    const { world, taskJournalFile } = await setupWorld({
      douyinAutonomousInteract: true,
      ask: async () => {
        askCount += 1;
        return 'yes';
      },
    });
    expect((await runTool(world, 'browser_click', { index: 4 })).failed).toBeUndefined();
    expect(askCount).toBe(0);
    await runTool(world, 'browser_type', { index: 2, text: '这个奶泡打发节奏好稳！' });
    expect((await runTool(world, 'browser_press', { index: 2, key: 'Enter' })).failed).toBeUndefined();
    expect(askCount).toBe(0);
    const receipts = JSON.parse(readFileSync(taskJournalFile, 'utf8'));
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({ phase: 'verified', intent: 'platform-write' });
    expect(receipts[0].grantDigest).toBeTruthy();
    expect(receipts[1]).toMatchObject({ phase: 'submitted', intent: 'platform-write' });
    expect(receipts[1].grantDigest).toBeTruthy();
  });

  it('prompts when douyinAutonomousInteract is false or accountRef mismatches', async () => {
    let askDisabled = 0;
    const disabled = await setupWorld({ douyinAutonomousInteract: false, ask: async () => { askDisabled += 1; return 'no'; } });
    expect((await runTool(disabled.world, 'browser_click', { index: 4 })).failed).toBe(true);
    expect(askDisabled).toBe(1);

    let askMismatch = 0;
    const mismatch = await setupWorld({
      douyinAutonomousInteract: true,
      douyinDirectPublishAccountRef: `${DY_USER}/different-account`,
      ask: async () => { askMismatch += 1; return 'no'; },
    });
    expect((await runTool(mismatch.world, 'browser_click', { index: 4 })).failed).toBe(true);
    expect(askMismatch).toBe(1);
  });

  it('keeps hard guard.ts refusals and already-pressed toggles blocked', async () => {
    let askCount = 0;
    const { world, bridge } = await setupWorld({ douyinAutonomousInteract: true, ask: async () => { askCount += 1; return 'yes'; } });
    expect((await runTool(world, 'browser_click', { index: 7 })).failed).toBe(true);
    expect((await runTool(world, 'browser_click', { index: 8 })).failed).toBe(true);
    expect(askCount).toBe(0);
    expect(bridge.calls.filter((c) => c.op === 'click')).toHaveLength(0);
  });

  it('trips circuit-breaker on risk-control notice while read-only browsing continues', async () => {
    const bridge = new FakeDouyinBridge();
    bridge.clickSucceedsToggle = false;
    bridge.clickStatusMessages = ['操作太频繁，请稍后再试'];
    const { world } = await setupWorld({ bridge, douyinAutonomousInteract: true });

    const first = await runTool(world, 'browser_click', { index: 4 });
    expect(first.failed).toBe(true);
    expect(first.text).toContain('熔断');

    const second = await runTool(world, 'browser_click', { index: 5 });
    expect(second.failed).toBe(true);
    expect(second.text).toContain('熔断');

    expect((await runTool(world, 'browser_read', {})).failed).toBeUndefined();
    expect((await runTool(world, 'browser_scroll', { down: true, pages: 1 })).failed).toBeUndefined();
  });

  it('trips circuit-breaker after 3 consecutive Douyin write failures', async () => {
    const bridge = new FakeDouyinBridge();
    bridge.clickRefuseMessage = 'network timeout';
    const { world } = await setupWorld({ bridge, douyinAutonomousInteract: true });
    for (let i = 0; i < 3; i++) {
      expect((await runTool(world, 'browser_click', { index: 4 })).failed).toBe(true);
    }
    bridge.clickRefuseMessage = null;
    bridge.clickSucceedsToggle = true;
    const fourth = await runTool(world, 'browser_click', { index: 5 });
    expect(fourth.failed).toBe(true);
    expect(fourth.text).toContain('熔断');
  });

  it('still prompts on non-toggle Douyin write controls (e.g. 弹幕) and does not falsely trip breaker on educational content mentioning 风控/禁言', async () => {
    let askCount = 0;
    const bridge = new FakeDouyinBridge();
    bridge.elementsById[9] = mkEl(9, '弹幕');
    bridge.state = makePage({
      content: '科普：如何避免抖音风控、禁言、验证码和风险提示\n*[4]<button >点赞 />\n*[9]<button >弹幕 />',
      elements: [
        ...makePage().elements,
        { id: 9, label: '弹幕' },
      ],
    });
    const { world } = await setupWorld({
      bridge,
      douyinAutonomousInteract: true,
      ask: async () => {
        askCount += 1;
        return 'no';
      },
    });
    // Liking an educational video mentioning 风控/禁言/风险提示 succeeds without tripping breaker
    const likeRes = await runTool(world, 'browser_click', { index: 4 });
    expect(likeRes.failed).toBeUndefined();
    expect(askCount).toBe(0);

    // Non-toggle write action (弹幕) MUST NOT bypass approval popup
    const danmakuRes = await runTool(world, 'browser_click', { index: 9 });
    expect(danmakuRes.failed).toBe(true);
    expect(askCount).toBe(1);
  });

  it('allows Douyin comment reply without popup when douyinDirectPublish is false but douyinAutonomousInteract is true', async () => {
    let askCount = 0;
    const bridge = new FakeDouyinBridge();
    bridge.elementsById[2] = mkEl(2, '回复阿飞', { placeholder: '回复 @阿飞' });
    bridge.pressStatusMessages = ['回复成功'];
    bridge.state = {
      ...makePage({
        elements: makePage().elements.map((el) => (el.id === 2 ? { ...el, label: '回复阿飞' } : el)),
      }),
      replyTargets: [
        {
          boxId: 2,
          fingerprint: 'a'.repeat(64),
          evidenceHash: 'b'.repeat(64),
          author: '阿飞',
          authorRef: `${DY_USER}/author-99`,
          context: '拉花温度多少合适？',
          timestamp: '刚刚',
          needsExpand: false,
        },
      ],
    } as Page;
    const { world } = await setupWorld({
      bridge,
      douyinDirectPublish: false,
      douyinAutonomousInteract: true,
      ask: async () => {
        askCount += 1;
        return 'no';
      },
    });
    await runTool(world, 'browser_type', { index: 2, text: '一般 58 到 62 度左右最顺滑' });
    const res = await runTool(world, 'browser_press', { index: 2, key: 'Enter' });
    expect(res.failed).toBeUndefined();
    expect(askCount).toBe(0);
  });

  it('surfaces editable comment boxes past body truncation and submits div comment boxes via Enter with UI-observed fallback', async () => {
    let askCount = 0;
    const bridge = new FakeDouyinBridge();
    bridge.pressStatusMessages = [];
    bridge.appendDraftOnPress = true;
    bridge.elementsById[133] = mkEl(133, '留下你的精彩评论吧', {
      tag: 'div',
      role: '',
      placeholder: '',
      editable: true,
    });
    const longContent = `${'评论列表占位内容 '.repeat(700)}\n*[133]<div >留下你的精彩评论吧 />`;
    bridge.state = makePage({
      content: longContent,
      elements: [
        ...makePage().elements,
        { id: 1, label: '搜索你感兴趣的内容', editable: true } as unknown as { id: number; label: string; pressed?: boolean },
        { id: 133, label: '留下你的精彩评论吧', editable: true } as unknown as { id: number; label: string; pressed?: boolean },
      ],
    });
    const { world, taskJournalFile, dir } = await setupWorld({
      bridge,
      douyinAutonomousInteract: true,
      ask: async () => {
        askCount += 1;
        return 'no';
      },
    });
    const readOut = await runTool(world, 'browser_read', {});
    expect(readOut.text).toContain('页面可输入控件');
    expect(readOut.text).toContain('[133] 留下你的精彩评论吧');
    // Non-search editable control appears before search input.
    expect(readOut.text.indexOf('[133] 留下你的精彩评论吧')).toBeLessThan(readOut.text.indexOf('[1] 搜索你感兴趣的内容'));

    const typed = await runTool(world, 'browser_type', { index: 133, text: '节奏拿捏得很舒服' });
    expect(typed.failed).toBeUndefined();
    const pressed = await runTool(world, 'browser_press', { index: 133, key: 'Enter' });
    expect(pressed.failed).toBeUndefined();
    expect(askCount).toBe(0);

    const receipts = JSON.parse(readFileSync(taskJournalFile, 'utf8'));
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      phase: 'submitted',
      outcome: 'remote-acknowledged',
      intent: 'platform-write',
    });

    const expPath = join(dir, 'growth', 'operation-experiences.jsonl');
    const expText = readFileSync(expPath, 'utf8');
    expect(expText).toContain('douyin_browse_comment');
  });

  it('keeps the same BrowserWorld instance across start() and tools() when wrapped by withBoundedWorldToolReceipts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-dy-bounded-'));
    const bridge = new FakeDouyinBridge();
    const def = withBoundedWorldToolReceipts(browserDefinition({
      bridge,
      selfTime: () => ({ ...SELF_TIME_DEFAULTS, enabled: true, actions: true, douyinAutonomousInteract: true }),
      modelLanguage: () => 'zh',
      language: () => 'zh',
      ask: async () => 'no',
      journalFile: join(dir, 'actions.json'),
      replyJournalFile: join(dir, 'replies.json'),
      taskJournalFile: join(dir, 'task-actions.json'),
    }) as Parameters<typeof withBoundedWorldToolReceipts>[0]);
    const world = def.create({ timezone: 'Asia/Shanghai' } as unknown as Parameters<typeof def.create>[0]) as unknown as BrowserWorld;
    await world.start(makeHost());
    await runTool(world, 'browser_open', { url: DY_VIDEO_URL });
    await runTool(world, 'browser_type', { index: 2, text: '测试同实例回执链路' });
    const res = await runTool(world, 'browser_press', { index: 2, key: 'Enter' });
    expect(res.failed).toBeUndefined();
    expect(res.text).not.toContain('对外发送记录不可用');
  });
});
