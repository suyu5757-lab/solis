/**
 * Platform MCP client adapters (Streamable HTTP + JSON-RPC + SSE) and crash-safe
 * single-profile file lock for Creator Ops.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface McpToolCallResult<T = Record<string, unknown>> {
  ok: boolean;
  data?: T;
  rawText?: string;
  error?: string;
}

export interface CreatorAdapterOptions {
  endpointUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Skip MCP initialize handshake for pure stateless JSON-RPC mocks/endpoints. */
  skipInitialize?: boolean;
}

interface LockFilePayload {
  pid?: number;
  at?: string;
  token?: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export class ExclusiveFileLock {
  private readonly staleMs: number;
  private activeToken: string | null = null;

  constructor(private readonly lockFilePath: string, opts: { staleMs?: number } = {}) {
    this.staleMs = Math.max(5_000, opts.staleMs ?? 120_000);
  }

  private isExistingLockStale(now = Date.now()): boolean {
    try {
      const raw = readFileSync(this.lockFilePath, 'utf8');
      const parsed = JSON.parse(raw) as LockFilePayload;
      if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) return true;
      if (typeof parsed.at === 'string') {
        const ts = Date.parse(parsed.at);
        if (Number.isFinite(ts) && now - ts > this.staleMs) return true;
      }
      return false;
    } catch {
      try {
        const mtime = statSync(this.lockFilePath).mtimeMs;
        return now - mtime > this.staleMs;
      } catch {
        return true;
      }
    }
  }

  acquire(now = Date.now()): { ok: boolean; error?: string; recoveredStale?: boolean } {
    const token = randomUUID();
    const payload = JSON.stringify({ pid: process.pid, at: new Date(now).toISOString(), token });
    const tryCreate = (): { ok: boolean; code?: string; message?: string } => {
      try {
        mkdirSync(dirname(this.lockFilePath), { recursive: true });
        writeFileSync(this.lockFilePath, payload, { flag: 'wx', mode: 0o600 });
        this.activeToken = token;
        return { ok: true };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return { ok: false, code, message: err instanceof Error ? err.message : String(err) };
      }
    };

    const first = tryCreate();
    if (first.ok) return { ok: true };
    if (first.code !== 'EEXIST') return { ok: false, error: first.message || 'lock create failed' };

    if (this.isExistingLockStale(now)) {
      try { unlinkSync(this.lockFilePath); } catch { /* raced with another cleaner */ }
      const retry = tryCreate();
      if (retry.ok) return { ok: true, recoveredStale: true };
    }
    return { ok: false, error: `lock already held: ${this.lockFilePath}` };
  }

  release(): void {
    const expectedToken = this.activeToken;
    this.activeToken = null;
    try {
      if (!existsSync(this.lockFilePath)) return;
      if (expectedToken) {
        const raw = readFileSync(this.lockFilePath, 'utf8');
        const parsed = JSON.parse(raw) as LockFilePayload;
        if (parsed.token && parsed.token !== expectedToken) return;
      }
      unlinkSync(this.lockFilePath);
    } catch { /* ignore */ }
  }

  async withLock<T>(work: () => Promise<T>): Promise<T> {
    const acquired = this.acquire();
    if (!acquired.ok) throw new Error(acquired.error || 'lock unavailable');
    try {
      return await work();
    } finally {
      this.release();
    }
  }
}

interface JsonRpcResponseEnvelope {
  error?: { code?: number; message?: string };
  result?: { isError?: boolean; content?: Array<{ text?: string }> };
}

/** Parses either plain JSON or Streamable HTTP SSE (`data: {...}`) JSON-RPC payloads. */
export function parseMcpHttpPayload(contentType: string, rawBody: string): JsonRpcResponseEnvelope | null {
  const ct = String(contentType ?? '').toLowerCase();
  const trimmed = String(rawBody ?? '').trim();
  if (!trimmed) return null;
  if (ct.includes('text/event-stream') || /^event:|^data:/m.test(trimmed)) {
    const dataBlocks: string[] = [];
    let current: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        current.push(line.slice(5).trimStart());
      } else if (line.trim() === '' && current.length) {
        dataBlocks.push(current.join('\n'));
        current = [];
      }
    }
    if (current.length) dataBlocks.push(current.join('\n'));
    for (let i = dataBlocks.length - 1; i >= 0; i--) {
      const candidate = dataBlocks[i]!.trim();
      if (!candidate || candidate === '[DONE]') continue;
      try {
        return JSON.parse(candidate) as JsonRpcResponseEnvelope;
      } catch { /* try earlier event */ }
    }
    return null;
  }
  try {
    return JSON.parse(trimmed) as JsonRpcResponseEnvelope;
  } catch {
    return null;
  }
}

class McpHttpSessionClient {
  private sessionId: string | null = null;
  private initialized = false;
  private nextId = 1;

  constructor(private readonly opts: CreatorAdapterOptions) {}

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  private async postJsonRpc(payload: Record<string, unknown>): Promise<{ status: number; ok: boolean; sessionId: string | null; envelope: JsonRpcResponseEnvelope | null }> {
    const fetchFn = this.opts.fetchImpl ?? fetch;
    const timeoutMs = Math.max(3_000, Math.min(120_000, this.opts.timeoutMs ?? 30_000));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(this.opts.endpointUrl, {
        method: 'POST',
        headers: this.headers(),
        signal: ctrl.signal,
        body: JSON.stringify(payload),
      });
      const returnedSession = res.headers?.get?.('mcp-session-id') || res.headers?.get?.('Mcp-Session-Id') || null;
      const contentType = res.headers?.get?.('content-type') || '';
      const rawText = typeof res.text === 'function'
        ? await res.text()
        : JSON.stringify(await res.json());
      return {
        status: res.status,
        ok: res.ok,
        sessionId: returnedSession,
        envelope: parseMcpHttpPayload(contentType, rawText),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized || this.opts.skipInitialize) return;
    try {
      const initRes = await this.postJsonRpc({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'coopanion-creator', version: '1.0.0' },
        },
      });
      if (initRes.sessionId) this.sessionId = initRes.sessionId;
      if (initRes.ok && !initRes.envelope?.error) {
        this.initialized = true;
        await this.postJsonRpc({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
          params: {},
        }).catch(() => undefined);
      }
    } catch {
      // Stateless JSON-RPC mocks may not implement initialize; allow direct tools/call fallback.
    }
  }

  async callTool<T = Record<string, unknown>>(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult<T>> {
    try {
      await this.ensureInitialized();
      let res = await this.postJsonRpc({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      });
      // Re-initialize once if the MCP server expired or rejected a stale session ID.
      if (!res.ok && (res.status === 400 || res.status === 404) && this.sessionId && !this.opts.skipInitialize) {
        this.sessionId = null;
        this.initialized = false;
        await this.ensureInitialized();
        res = await this.postJsonRpc({
          jsonrpc: '2.0',
          id: this.nextId++,
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        });
      }
      if (res.sessionId) this.sessionId = res.sessionId;
      if (!res.ok) return { ok: false, error: `MCP HTTP ${res.status}` };
      const body = res.envelope;
      if (!body) return { ok: false, error: 'MCP returned empty or unparseable payload' };
      if (body.error) return { ok: false, error: body.error.message || 'MCP error' };
      const text = (body.result?.content ?? []).map((c) => c.text ?? '').filter(Boolean).join('\n').trim();
      if (body.result?.isError) return { ok: false, rawText: text, error: text || 'MCP tool error' };
      try {
        return { ok: true, data: JSON.parse(text) as T, rawText: text };
      } catch {
        return { ok: true, rawText: text };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export class XhsMcpAdapter {
  private readonly lock: ExclusiveFileLock | null;
  private readonly client: McpHttpSessionClient;

  constructor(private readonly opts: CreatorAdapterOptions & { lockFilePath?: string; lockStaleMs?: number }) {
    this.lock = opts.lockFilePath ? new ExclusiveFileLock(opts.lockFilePath, { staleMs: opts.lockStaleMs }) : null;
    this.client = new McpHttpSessionClient(opts);
  }

  private async runLocked<T>(fn: () => Promise<McpToolCallResult<T>>): Promise<McpToolCallResult<T>> {
    if (!this.lock) return fn();
    try {
      return await this.lock.withLock(fn);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  checkLogin(): Promise<McpToolCallResult<{ loggedIn?: boolean; nickname?: string }>> {
    return this.runLocked(() => this.client.callTool('check_login_status', {}));
  }

  publishContent(input: { title: string; content: string; images: string[]; tags?: string[] }): Promise<McpToolCallResult<{ noteId?: string; url?: string }>> {
    return this.runLocked(() => this.client.callTool('publish_content', {
      title: input.title,
      content: input.content,
      images: input.images,
      ...(input.tags?.length ? { tags: input.tags } : {}),
    }));
  }

  searchFeeds(keyword: string, limit = 10): Promise<McpToolCallResult<{ feeds?: unknown[] }>> {
    return this.runLocked(() => this.client.callTool('search_feeds', { keyword, limit }));
  }

  getFeedDetail(feedId: string, xsecToken?: string): Promise<McpToolCallResult<Record<string, unknown>>> {
    return this.runLocked(() => this.client.callTool('get_feed_detail', {
      feed_id: feedId,
      ...(xsecToken ? { xsec_token: xsecToken } : {}),
    }));
  }

  replyCommentInFeed(input: { feedId: string; commentId: string; content: string; xsecToken?: string }): Promise<McpToolCallResult<{ replied?: boolean }>> {
    return this.runLocked(() => this.client.callTool('reply_comment_in_feed', {
      feed_id: input.feedId,
      comment_id: input.commentId,
      content: input.content,
      ...(input.xsecToken ? { xsec_token: input.xsecToken } : {}),
    }));
  }
}

export class DouyinMcpAdapter {
  private readonly client: McpHttpSessionClient;

  constructor(private readonly opts: CreatorAdapterOptions & { sauFallbackEnabled?: boolean }) {
    this.client = new McpHttpSessionClient(opts);
  }

  get sauFallbackEnabled(): boolean {
    return this.opts.sauFallbackEnabled === true;
  }

  checkLogin(): Promise<McpToolCallResult<{ loggedIn?: boolean; nickname?: string }>> {
    return this.client.callTool('check_login_status', {});
  }

  fetchComments(awemeId: string, limit = 20): Promise<McpToolCallResult<{ comments?: unknown[] }>> {
    return this.client.callTool('get_comments', { aweme_id: awemeId, count: limit });
  }

  replyComment(input: { awemeId: string; commentId: string; text: string }): Promise<McpToolCallResult<{ replied?: boolean }>> {
    return this.client.callTool('reply_comment', {
      aweme_id: input.awemeId,
      comment_id: input.commentId,
      text: input.text,
    });
  }

  preparePublish(input: { title: string; body: string; images: string[]; tags?: string[] }): Promise<McpToolCallResult<{ prepareId?: string }>> {
    return this.client.callTool('prepare_publish', input);
  }

  confirmPublish(prepareId: string): Promise<McpToolCallResult<{ awemeId?: string; url?: string }>> {
    return this.client.callTool('confirm_publish', { prepare_id: prepareId });
  }
}
