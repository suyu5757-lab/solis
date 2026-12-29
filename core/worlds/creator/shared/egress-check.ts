/**
 * Creator Ops network split-routing preflight (`gemini` via proxy vs domestic `douyin`/`xiaohongshu` DIRECT).
 * Reads macOS `scutil --proxy` and environment proxy variables without hardcoding any proxy server addresses.
 */
import { execFile } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CREATOR_PROXY_DOMAINS = [
  'gemini.google.com',
  '*.googleusercontent.com',
  '*.googleapis.com',
] as const;

export const CREATOR_DIRECT_DOMAINS = [
  'creator.douyin.com',
  '*.douyin.com',
  '*.bytedance.com',
  'www.jianying.com',
  '*.jianying.com',
  '*.ulikecam.com',
  '*.capcut.cn',
  '*.ibytedtos.com',
  '*.byteimg.com',
  'edith.xiaohongshu.com',
  'www.xiaohongshu.com',
  '*.xiaohongshu.com',
  '*.xhscdn.com',
  'myip.ipip.net',
  'whois.pconline.com.cn',
] as const;

export type ProxyRouteResolver = (targetUrl: string) => Promise<{ proxy: string | null; rule: string }>;

export interface HostRouteVerdict {
  url: string;
  route: 'direct' | 'proxy';
  proxy?: string;
  rule: string;
  expected: 'direct' | 'proxy';
  ok: boolean;
  /** Optional live probe summary (e.g. egress location or HTTP status). */
  probeDetail?: string;
  /** Resolved IP location string when live domestic egress probe ran. */
  egressLocation?: string;
}

export interface CreatorNetworkPreflightResult {
  ok: boolean;
  gemini: HostRouteVerdict;
  douyin: HostRouteVerdict;
  xiaohongshu: HostRouteVerdict;
  jianying: HostRouteVerdict;
  warnings: string[];
  recommendedDirectDomains: readonly string[];
  recommendedProxyDomains: readonly string[];
  liveProbeRan?: boolean;
}

function hostMatchesPattern(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.trim().toLowerCase().replace(/^\.+/, '');
  if (!p) return false;
  if (p === '*') return true;
  if (p.startsWith('*.')) {
    const suffix = p.slice(2);
    return h === suffix || h.endsWith(`.${suffix}`);
  }
  return h === p || h.endsWith(`.${p}`);
}

interface ParsedSystemProxy {
  httpProxy: string | null;
  httpsProxy: string | null;
  socksProxy: string | null;
  pacEnabled: boolean;
  exceptions: string[];
}

export function parseScutilProxyOutput(raw: string): ParsedSystemProxy {
  const str = (key: string): string => {
    const m = new RegExp(`\\b${key}\\s*:\\s*([^\\n]+)`).exec(raw);
    return m?.[1]?.trim() ?? '';
  };
  const enabled = (key: string): boolean => str(key) === '1';
  const hostPort = (hostKey: string, portKey: string, scheme: string): string | null => {
    const host = str(hostKey);
    const port = str(portKey);
    return host && port ? `${scheme}://${host}:${port}` : null;
  };
  const exceptions: string[] = [];
  const exBlock = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(raw);
  if (exBlock?.[1]) {
    for (const m of exBlock[1].matchAll(/\d+\s*:\s*([^\n]+)/g)) {
      const item = m[1]?.trim();
      if (item) exceptions.push(item);
    }
  }
  return {
    httpProxy: enabled('HTTPEnable') ? hostPort('HTTPProxy', 'HTTPPort', 'http') : null,
    httpsProxy: enabled('HTTPSEnable') ? hostPort('HTTPSProxy', 'HTTPSPort', 'http') : null,
    socksProxy: enabled('SOCKSEnable') ? hostPort('SOCKSProxy', 'SOCKSPort', 'socks5') : null,
    pacEnabled: enabled('ProxyAutoConfigEnable'),
    exceptions,
  };
}

async function readMacOsProxy(): Promise<ParsedSystemProxy | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], { timeout: 3_000 });
    return parseScutilProxyOutput(stdout);
  } catch {
    return null;
  }
}

/**
 * Resolves the effective route (`direct` vs `proxy`) for a URL using env vars + macOS `scutil --proxy`.
 * Note: When a TUN/Clash ruleset routes domains transparently via a local proxy port, `scutil` may still
 * report the local proxy port for all hosts; callers can pass a custom `resolveRoute` or rely on warnings.
 */
export async function defaultCreatorRouteResolver(targetUrl: string): Promise<{ proxy: string | null; rule: string }> {
  let host = '';
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return { proxy: null, rule: 'DIRECT (invalid url)' };
  }
  const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (noProxy.some((pat) => hostMatchesPattern(host, pat))) {
    return { proxy: null, rule: 'DIRECT (NO_PROXY)' };
  }
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
  if (envProxy.trim()) {
    return { proxy: envProxy.trim(), rule: 'ENV_PROXY' };
  }
  const sys = await readMacOsProxy();
  if (!sys) return { proxy: null, rule: 'DIRECT' };
  if (sys.exceptions.some((pat) => hostMatchesPattern(host, pat))) {
    return { proxy: null, rule: 'DIRECT (macOS ExceptionsList)' };
  }
  const active = sys.httpsProxy || sys.httpProxy || sys.socksProxy;
  if (active) {
    return { proxy: active, rule: 'MACOS_SYSTEM_PROXY' };
  }
  if (sys.pacEnabled) {
    return { proxy: 'pac://auto', rule: 'MACOS_PAC' };
  }
  return { proxy: null, rule: 'DIRECT' };
}

interface DomesticIpProbeCache {
  at: number;
  isMainlandChina: boolean;
  location: string;
  source: string;
  ok: boolean;
}

const PROBE_CACHE_TTL_MS = 15_000;
let cachedIpProbe: DomesticIpProbeCache | null = null;

function classifyMainlandChina(locationText: string): boolean {
  const txt = locationText.trim();
  if (!txt) return false;
  if (/香港|澳门|澳門|台湾|臺灣|hong\s*kong|macau|taiwan|united states|japan|singapore|korea|europe|germany|uk|\bus\b|\bjp\b|\bsg\b/i.test(txt)) {
    return false;
  }
  return /中国|中國|china|\bcn\b|北京|上海|广东|深圳|广州|浙江|杭州|江苏|南京|四川|成都|湖北|武汉|福建|山东|陕西|重庆|天津|湖南|河南|河北|安徽|辽宁|吉林|黑龙江|云南|贵州|广西|江西|山西|甘肃|海南/i.test(txt);
}

async function probeDomesticIpLocation(fetchFn: typeof fetch, bypassCache = false): Promise<DomesticIpProbeCache> {
  if (!bypassCache && cachedIpProbe && Date.now() - cachedIpProbe.at < PROBE_CACHE_TTL_MS) {
    return cachedIpProbe;
  }

  try {
    const res = await fetchFn('https://myip.ipip.net/json', {
      method: 'GET',
      signal: AbortSignal.timeout(3_500),
      headers: { 'user-agent': 'Coopanion/1.0' },
    });
    if (res.ok) {
      const json = await res.json() as { data?: { location?: string[] } };
      const locParts = Array.isArray(json?.data?.location) ? json.data.location.filter(Boolean) : [];
      const location = locParts.join(' ').trim();
      if (location) {
        const result: DomesticIpProbeCache = {
          at: Date.now(),
          isMainlandChina: classifyMainlandChina(location),
          location,
          source: 'myip.ipip.net',
          ok: true,
        };
        if (!bypassCache) cachedIpProbe = result;
        return result;
      }
    }
  } catch { /* fall back */ }

  try {
    const res = await fetchFn('https://whois.pconline.com.cn/ipJson.jsp?json=true', {
      method: 'GET',
      signal: AbortSignal.timeout(3_500),
      headers: { 'user-agent': 'Coopanion/1.0' },
    });
    if (res.ok) {
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      const rawBuf = Buffer.from(await res.arrayBuffer());
      let text = '';
      if (/gbk|gb2312|gb18030/.test(contentType)) {
        try {
          text = new TextDecoder('gbk').decode(rawBuf);
        } catch {
          text = rawBuf.toString('utf8');
        }
      } else {
        text = rawBuf.toString('utf8');
        if (text.includes('\uFFFD')) {
          try { text = new TextDecoder('gbk').decode(rawBuf); } catch { /* keep utf8 */ }
        }
      }
      const json = JSON.parse(text.trim()) as { pro?: string; city?: string; addr?: string };
      const location = [json.pro, json.city, json.addr].filter(Boolean).join(' ').trim();
      if (location) {
        const result: DomesticIpProbeCache = {
          at: Date.now(),
          isMainlandChina: classifyMainlandChina(location),
          location,
          source: 'whois.pconline.com.cn',
          ok: true,
        };
        if (!bypassCache) cachedIpProbe = result;
        return result;
      }
    }
  } catch { /* ignore */ }

  return {
    at: Date.now(),
    isMainlandChina: false,
    location: 'unknown (probe unreachable)',
    source: 'none',
    ok: false,
  };
}

function probeHeadWithLargeHeaders(url: string, timeoutMs: number): Promise<{ ok: boolean; status?: number; detail: string }> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      resolve({ ok: false, detail: 'unreachable (invalid url)' });
      return;
    }
    const reqFn = parsed.protocol === 'http:' ? httpRequest : httpsRequest;
    let settled = false;
    const finish = (result: { ok: boolean; status?: number; detail: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = reqFn(
      parsed,
      {
        method: 'HEAD',
        timeout: timeoutMs,
        maxHeaderSize: 65_536,
        headers: { 'user-agent': 'Coopanion/1.0' },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        const reachable = status >= 200 && status < 500;
        finish({ ok: reachable, status, detail: `HTTP ${status}` });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
    });
    req.on('error', (err) => {
      const code = (err as { code?: string }).code;
      const detail = code ? `${err.message}: ${code}` : err.message;
      finish({ ok: false, detail: `unreachable (${detail.slice(0, 100)})` });
    });
    req.end();
  });
}

export async function probeHttpReachable(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
  largeHeaderFallback: (u: string, ms: number) => Promise<{ ok: boolean; status?: number; detail: string }> = probeHeadWithLargeHeaders,
): Promise<{ ok: boolean; status?: number; detail: string }> {
  try {
    const res = await fetchFn(url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'Coopanion/1.0' },
    });
    // Treat 2xx/3xx/4xx (e.g. 301/302 login redirect or 401/403 unauthenticated) as network-reachable;
    // only 5xx server errors or transport failures are marked unreachable.
    const reachable = res.status >= 200 && res.status < 500;
    return { ok: reachable, status: res.status, detail: `HTTP ${res.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error && err.cause ? err.cause : null;
    const causeCode = cause && typeof cause === 'object' && 'code' in cause && typeof (cause as { code?: unknown }).code === 'string'
      ? (cause as { code: string }).code
      : '';
    const causeMsg = cause instanceof Error ? cause.message : '';
    if (causeCode === 'UND_ERR_HEADERS_OVERFLOW' || /UND_ERR_HEADERS_OVERFLOW|Headers Overflow/i.test(`${msg} ${causeMsg}`)) {
      // Google/Gemini responses frequently exceed Node undici's default 16KB header limit;
      // retry via node:https with 64KB maxHeaderSize to verify the real HTTP status.
      return largeHeaderFallback(url, timeoutMs);
    }
    const suffix = causeCode && !msg.includes(causeCode)
      ? `: ${causeCode}`
      : (causeMsg && causeMsg !== msg ? `: ${causeMsg.slice(0, 48)}` : '');
    return { ok: false, detail: `unreachable (${`${msg}${suffix}`.slice(0, 100)})` };
  }
}

/**
 * Checks whether Creator Ops split routing meets the safety contract:
 * - `gemini.google.com` should traverse a proxy (or be reachable in live probe),
 * - domestic `creator.douyin.com` & `edith.xiaohongshu.com` should bypass overseas proxies (`DIRECT`).
 */
export async function checkCreatorNetworkPreflight(opts: {
  resolveRoute?: ProxyRouteResolver;
  /** Set true when Clash/Mihomo handles domain DIRECT rules internally behind a local proxy port. */
  proxyHandlesDomesticDirect?: boolean;
  /** When true, performs live IP geolocation + HEAD connectivity probes (catches TUN-mode proxy leaks). */
  probeLiveEgress?: boolean;
  fetchImpl?: typeof fetch;
} = {}): Promise<CreatorNetworkPreflightResult> {
  const resolver = opts.resolveRoute ?? defaultCreatorRouteResolver;
  const domesticDelegated = opts.proxyHandlesDomesticDirect === true;

  const inspect = async (url: string, expected: 'direct' | 'proxy'): Promise<HostRouteVerdict> => {
    const resolved = await resolver(url);
    const route: 'direct' | 'proxy' = resolved.proxy ? 'proxy' : 'direct';
    const ok = expected === route || (expected === 'direct' && domesticDelegated);
    return {
      url,
      route,
      ...(resolved.proxy ? { proxy: resolved.proxy } : {}),
      rule: resolved.rule,
      expected,
      ok,
    };
  };

  const [gemini, douyin, xiaohongshu, jianying] = await Promise.all([
    inspect('https://gemini.google.com/app', 'proxy'),
    inspect('https://creator.douyin.com', 'direct'),
    inspect('https://edith.xiaohongshu.com', 'direct'),
    inspect('https://www.jianying.com', 'direct'),
  ]);

  const warnings: string[] = [];

  if (opts.probeLiveEgress) {
    const fetchFn = opts.fetchImpl ?? fetch;
    const bypassCache = Boolean(opts.fetchImpl);
    const [ipProbe, geminiProbe, xhsProbe, douyinProbe, jianyingProbe] = await Promise.all([
      probeDomesticIpLocation(fetchFn, bypassCache),
      probeHttpReachable(fetchFn, 'https://gemini.google.com/', 7_000),
      probeHttpReachable(fetchFn, 'https://edith.xiaohongshu.com', 3_500),
      probeHttpReachable(fetchFn, 'https://creator.douyin.com', 3_500),
      probeHttpReachable(fetchFn, 'https://www.jianying.com', 3_500),
    ]);

    gemini.probeDetail = geminiProbe.detail;
    if (geminiProbe.ok) {
      gemini.ok = true;
      if (gemini.route === 'direct') gemini.rule = `${gemini.rule} + LIVE_REACHABLE`;
    } else {
      gemini.ok = false;
      warnings.push(`Gemini 网页实测连通失败（${geminiProbe.detail}），请检查代理分流是否正常。`);
    }

    xiaohongshu.egressLocation = ipProbe.location;
    xiaohongshu.probeDetail = `ip=${ipProbe.location} (${ipProbe.source}), head=${xhsProbe.detail}`;
    douyin.egressLocation = ipProbe.location;
    douyin.probeDetail = `ip=${ipProbe.location} (${ipProbe.source}), head=${douyinProbe.detail}`;
    jianying.egressLocation = ipProbe.location;
    jianying.probeDetail = `ip=${ipProbe.location} (${ipProbe.source}), head=${jianyingProbe.detail}`;

    if (ipProbe.ok && ipProbe.isMainlandChina) {
      if (xhsProbe.ok) {
        xiaohongshu.ok = true;
        xiaohongshu.rule = `${xiaohongshu.rule} + LIVE_CN_DIRECT`;
      } else {
        xiaohongshu.ok = false;
        warnings.push(`小红书接口（edith.xiaohongshu.com）实测探针不可达（${xhsProbe.detail}），请检查网络连通性。`);
      }
      if (douyinProbe.ok) {
        douyin.ok = true;
        douyin.rule = `${douyin.rule} + LIVE_CN_DIRECT`;
      } else {
        douyin.ok = false;
        warnings.push(`抖音创作者中心（creator.douyin.com）实测探针不可达（${douyinProbe.detail}），请检查网络连通性。`);
      }
      if (jianyingProbe.ok) {
        jianying.ok = true;
        jianying.rule = `${jianying.rule} + LIVE_CN_DIRECT`;
      } else {
        jianying.ok = false;
        warnings.push(`剪映国内接口（www.jianying.com）实测探针不可达（${jianyingProbe.detail}），请确认 *.jianying.com 与 *.ulikecam.com 走国内 DIRECT 直连。`);
      }
    } else if (ipProbe.ok && !ipProbe.isMainlandChina) {
      xiaohongshu.ok = false;
      douyin.ok = false;
      jianying.ok = false;
      warnings.push(
        `实测出口归属地为非中国大陆（${ipProbe.location}），即使 TUN 模式下 scutil --proxy 为空也禁止放行小红书/抖音/剪映国内链路；请确认 *.xiaohongshu.com、*.douyin.com、*.jianying.com、*.ulikecam.com、myip.ipip.net 与 whois.pconline.com.cn 走国内 DIRECT 直连。`,
      );
    } else if (!ipProbe.ok) {
      xiaohongshu.ok = false;
      douyin.ok = false;
      jianying.ok = false;
      warnings.push(`国内 IP 归属地探针均不可达（${ipProbe.location}），为防止 TUN 海外出口误发已安全阻断；请确认 myip.ipip.net 与 whois.pconline.com.cn 可达并走 DIRECT。`);
    }
  } else {
    if (!gemini.ok) {
      warnings.push('Gemini 网页（gemini.google.com）当前走直连，国内网络可能无法打开或生图超时，请确认代理分流已开启。');
    }
    if (!douyin.ok) {
      warnings.push('抖音创作者中心（creator.douyin.com）当前检测到走代理而非 DIRECT 直连，存在触发滑块/风控风险；请在代理规则中将 *.douyin.com 设为 DIRECT（若已在 Clash/Mihomo 规则内分流直连，可在配置中开启 proxyHandlesDomesticDirect）。');
    }
    if (!xiaohongshu.ok) {
      warnings.push('小红书接口（edith.xiaohongshu.com）当前检测到走代理而非 DIRECT 直连，存在触发风控或踢下线风险；请在代理规则中将 *.xiaohongshu.com 设为 DIRECT。');
    }
    if (!jianying.ok) {
      warnings.push('剪映国内域名（www.jianying.com）当前检测到走代理而非 DIRECT 直连；请在代理规则中将 *.jianying.com、*.ulikecam.com、*.capcut.cn 及 VideoFusion-macOS 进程设为 DIRECT 国内直连。');
    }
  }

  return {
    ok: gemini.ok && douyin.ok && xiaohongshu.ok && jianying.ok,
    gemini,
    douyin,
    xiaohongshu,
    jianying,
    warnings,
    recommendedDirectDomains: CREATOR_DIRECT_DOMAINS,
    recommendedProxyDomains: CREATOR_PROXY_DOMAINS,
    liveProbeRan: opts.probeLiveEgress === true,
  };
}
