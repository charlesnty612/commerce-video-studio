/**
 * v3.3 Webhook 通知模块（支持飞书 / 企业微信 / 钉钉 / 通用 JSON）。
 * 批量或定时任务完成后自动推送成片状态与交付 ZIP 下载路径。
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5000;

/** 公共 DoH（DNS over HTTPS）JSON 接口，用于解析 fake-IP 域名背后的真实公网 A 记录并固定连接。 */
const DOH_ENDPOINTS = Object.freeze([
  'https://dns.alidns.com/resolve',
  'https://cloudflare-dns.com/dns-query',
]);

export const WEBHOOK_CHANNELS = Object.freeze([
  { id: 'feishu', label: '飞书机器人 Webhook' },
  { id: 'wecom', label: '企业微信机器人 Webhook' },
  { id: 'dingtalk', label: '钉钉机器人 Webhook' },
  { id: 'generic', label: '通用 JSON Webhook' },
]);

export function normalizeWebhookChannel(channel) {
  const val = String(channel || '').trim().toLowerCase();
  if (val === 'feishu' || val === 'wecom' || val === 'dingtalk' || val === 'generic') return val;
  return 'generic';
}

export function validateWebhookUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) throw Object.assign(new Error('Webhook URL 不能为空'), { code: 'INVALID_ARGUMENTS', status: 400 });
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw Object.assign(new Error('Webhook URL 格式无效'), { code: 'INVALID_ARGUMENTS', status: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Webhook URL 仅支持 http/https 协议'), { code: 'INVALID_ARGUMENTS', status: 400 });
  }
  return parsed.toString();
}

function webhookUrlBlockedError(message) {
  return Object.assign(new Error(message), { code: 'WEBHOOK_URL_BLOCKED', status: 400 });
}

function webhookTimeoutError(timeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS) {
  return Object.assign(new Error(`Webhook 请求超时（${timeoutMs}ms），已中止`), {
    code: 'WEBHOOK_TIMEOUT',
    status: 504,
  });
}

function abortErrorFromSignal(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return webhookTimeoutError();
}

/** 让任意异步步骤（DNS、DoH、HTTP 请求）受同一个 AbortSignal 总超时约束。 */
function waitWithSignal(promise, signal) {
  const task = Promise.resolve(promise);
  if (!signal) return task;
  if (signal.aborted) {
    task.catch(() => {});
    return Promise.reject(abortErrorFromSignal(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortErrorFromSignal(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** 具体解析地址只允许在调试模式下输出到服务端日志，避免对外形成内网 DNS/拓扑探测 oracle。 */
function debugWebhookLog(message) {
  if (process.env.WEBHOOK_DEBUG === '1') {
    console.warn(`[webhook] ${message}`);
  }
}

function parseIPv4(ip) {
  const parts = String(ip).trim().split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    nums.push(n);
  }
  return (((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0);
}

/** 回环、私网、链路本地/元数据、CGNAT、多播与各类保留网段均视为危险地址。 */
function isBlockedIPv4(ip) {
  const n = parseIPv4(ip);
  if (n === null) return true;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8、10/8、127/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 169 && b === 254) return true; // 169.254/16 链路本地与云元数据
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24、192.0.2/24
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99/24
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 基准测试保留段
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113/24
  if (a >= 224) return true; // 224/4 多播 + 240/4 保留
  return false;
}

/**
 * 198.18.0.0/15（基准测试保留段）常被代理软件（Clash/Surge 等）的 fake-IP DNS 用作外网域名的占位地址。
 * 该网段本身仍属受限网段：URL 字面量直接拒绝；域名经本机 DNS 解析到该网段时，必须再经公共 DoH 解析
 * 真实 A 记录全部为公网地址，并把连接固定到这些真实公网地址（WEBHOOK_ALLOW_FAKE_IP=1 为显式逃生阀，风险见 resolveWebhookTarget）。
 */
function isFakeIpPlaceholderIPv4(ip) {
  const n = parseIPv4(ip);
  if (n === null) return false;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  return a === 198 && (b === 18 || b === 19);
}

function parseIPv6(input) {
  let s = String(input).trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  const lastColon = s.lastIndexOf(':');
  if (lastColon < 0) return null;
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const parts = tail.split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
    const nums = parts.map(Number);
    if (nums.some((n) => n > 255)) return null;
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  if (s.indexOf('::') !== s.lastIndexOf('::')) return null;
  const doubleIdx = s.indexOf('::');
  let hextets;
  if (doubleIdx >= 0) {
    const leftStr = s.slice(0, doubleIdx);
    const rightStr = s.slice(doubleIdx + 2);
    const left = leftStr ? leftStr.split(':') : [];
    const right = rightStr ? rightStr.split(':') : [];
    if (left.some((p) => !/^[0-9a-f]{1,4}$/.test(p)) || right.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    hextets = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    const parts = s.split(':');
    if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
    hextets = parts;
  }
  return hextets.map((h) => parseInt(h, 16));
}

function isBlockedIPv6(hextets) {
  const [h0, h1, h2, h3] = hextets;
  if (h0 === 0) return true; // 0000::/8：含 ::、::1、IPv4 映射/兼容地址（::ffff:x.x.x.x 等）
  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 已弃用站点本地
  if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 多播
  if (h0 === 0x0064 && h1 === 0xff9b && hextets.slice(2, 6).every((x) => x === 0)) return true; // NAT64 64:ff9b::/96
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true; // RFC 8215 本地 NAT64 64:ff9b:1::/48
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // 100::/64 discard-only
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0) return true; // 2001:2::/48 基准测试保留
  if (h0 === 0x2001 && h1 === 0x0db8) return true; // 2001:db8::/32 文档保留
  if (h0 === 0x2001 && h1 === 0x0000) return true; // 2001::/32 Teredo
  if (h0 === 0x2001 && (h1 & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID
  if (h0 === 0x2001 && (h1 & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
  if (h0 === 0x2002) return true; // 2002::/16 6to4
  if (h0 === 0x3fff && (h1 & 0xf000) === 0) return true; // 3fff::/20 文档保留（RFC 9637）
  if (h0 === 0x5f00) return true; // 5f00::/16 SRv6 SIDs
  return false;
}

function extractUrlHost(parsed) {
  const raw = String(parsed.hostname || '').toLowerCase();
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
}

function normalizeAddressEntries(raw) {
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const entries = [];
  for (const entry of list) {
    const address = typeof entry === 'string' ? entry.trim() : String(entry?.address || '').trim();
    if (!address) return { entries: [], invalid: true };
    const declared = Number(entry?.family);
    const version = isIP(address) || (declared === 4 || declared === 6 ? declared : 0);
    if (version !== 4 && version !== 6) return { entries: [], invalid: true };
    entries.push({ address, family: version });
  }
  return { entries, invalid: false };
}

function isPublicAddressEntry(entry) {
  if (entry.family === 4) return !isBlockedIPv4(entry.address);
  if (entry.family === 6) {
    const hextets = parseIPv6(entry.address);
    return Boolean(hextets) && !isBlockedIPv6(hextets);
  }
  return false;
}

async function requestDohJson(endpoint, hostname, signal) {
  const target = `${endpoint}?name=${encodeURIComponent(hostname)}&type=A`;
  return new Promise((resolve, reject) => {
    const req = https.request(target, {
      method: 'GET',
      agent: false,
      headers: { accept: 'application/dns-json' },
      signal,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          reject(new Error(`DoH HTTP ${status}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('DoH 响应不是合法 JSON'));
        }
      });
      res.on('error', (err) => reject(signal?.aborted ? abortErrorFromSignal(signal) : err));
    });
    req.on('error', (err) => reject(signal?.aborted ? abortErrorFromSignal(signal) : err));
    req.end();
  });
}

/**
 * 默认的真实地址解析器：依次请求阿里 DNS 与 Cloudflare DoH 的 JSON 接口，取 A 记录（type === 1），
 * 返回已校验并用于固定连接的真实公网地址。
 * 可通过 resolveRealAddressesImpl(hostname, { signal }) 注入替换以便测试。
 */
async function resolveRealAddresses(hostname, { signal } = {}) {
  let lastErr = null;
  for (const endpoint of DOH_ENDPOINTS) {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    try {
      const data = await waitWithSignal(requestDohJson(endpoint, hostname, signal), signal);
      if (Number(data?.Status) !== 0) throw new Error(`DoH Status=${data?.Status}`);
      const answers = Array.isArray(data?.Answer) ? data.Answer : [];
      const seen = new Set();
      const addresses = [];
      for (const answer of answers) {
        if (Number(answer?.type) !== 1) continue;
        const address = String(answer?.data || '').trim();
        if (isIP(address) !== 4 || seen.has(address)) continue;
        seen.add(address);
        addresses.push({ address, family: 4 });
      }
      if (!addresses.length) throw new Error('DoH 未返回 A 记录');
      return addresses;
    } catch (err) {
      if (signal?.aborted) throw abortErrorFromSignal(signal);
      lastErr = err;
      debugWebhookLog(`DoH 解析失败（${endpoint} host=${hostname}）：${err?.message || String(err)}`);
    }
  }
  throw lastErr || new Error('DoH 解析失败');
}

/**
 * 解析并校验 Webhook 目标，返回 { url, host, addresses }，其中 addresses 为已校验、用于固定连接的
 * [{ address, family }]。fake-IP 域名返回 DoH 校验过的真实公网地址；WEBHOOK_ALLOW_FAKE_IP=1 时保留
 * 本机 DNS 的占位地址（显式逃生阀）。allowPrivateHosts 为真时跳过网段判断，但仍尽量解析地址用于固定。
 */
async function resolveWebhookTarget(url, {
  allowPrivateHosts = false,
  lookupImpl,
  resolveRealAddressesImpl,
  signal,
} = {}) {
  const validUrl = validateWebhookUrl(url);
  const parsed = new URL(validUrl);
  const host = extractUrlHost(parsed);
  const ipVersion = isIP(host);
  const privateAllowed = Boolean(allowPrivateHosts) || process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS === '1';

  if (ipVersion === 4) {
    if (!privateAllowed && isBlockedIPv4(host)) {
      throw webhookUrlBlockedError(`Webhook 地址指向受限网段（${host}），已拒绝`);
    }
    return { url: validUrl, host, addresses: [{ address: host, family: 4 }] };
  }
  if (ipVersion === 6) {
    if (!privateAllowed) {
      const hextets = parseIPv6(host);
      if (!hextets || isBlockedIPv6(hextets)) {
        throw webhookUrlBlockedError(`Webhook 地址指向受限网段（${host}），已拒绝`);
      }
    }
    return { url: validUrl, host, addresses: [{ address: host, family: 6 }] };
  }

  const domain = host.replace(/\.+$/, '');
  const lookup = typeof lookupImpl === 'function' ? lookupImpl : dnsLookup;

  if (privateAllowed) {
    // 本地联调逃生阀：跳过网段判断，但仍解析地址用于固定连接；解析失败则退化为不固定（交给系统解析）
    let addresses = [];
    if (domain) {
      try {
        const raw = await waitWithSignal(Promise.resolve().then(() => lookup(domain, { all: true })), signal);
        const normalized = normalizeAddressEntries(raw);
        if (!normalized.invalid && normalized.entries.length) addresses = normalized.entries;
      } catch (err) {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        addresses = [];
      }
    }
    return { url: validUrl, host: domain || host, addresses };
  }

  if (!domain || domain === 'localhost' || domain.endsWith('.localhost')) {
    throw webhookUrlBlockedError(`Webhook 地址指向本机域名（${host}），已拒绝`);
  }

  let rawAddresses;
  try {
    rawAddresses = await waitWithSignal(Promise.resolve().then(() => lookup(domain, { all: true })), signal);
  } catch (err) {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    throw webhookUrlBlockedError(`Webhook 域名无法解析（${domain}），已拒绝`);
  }
  const normalized = normalizeAddressEntries(rawAddresses);
  if (normalized.invalid) {
    throw webhookUrlBlockedError(`Webhook 域名解析结果无效（${domain}），已拒绝`);
  }
  if (!normalized.entries.length) {
    throw webhookUrlBlockedError(`Webhook 域名无法解析（${domain}），已拒绝`);
  }

  let hasFakeIp = false;
  for (const entry of normalized.entries) {
    if (entry.family === 4 && isFakeIpPlaceholderIPv4(entry.address)) {
      hasFakeIp = true;
      continue;
    }
    if (!isPublicAddressEntry(entry)) {
      debugWebhookLog(`域名 ${domain} 的本机 DNS 解析到受限地址 ${entry.address}，已拒绝`);
      throw webhookUrlBlockedError('Webhook 域名解析到受限网段，已拒绝');
    }
  }

  let addresses = normalized.entries;
  if (hasFakeIp) {
    if (process.env.WEBHOOK_ALLOW_FAKE_IP === '1') {
      // 显式逃生阀：跳过 DoH 校验，直接把本机 DNS 的 fake-IP 占位地址交给代理建连。
      // 这会放弃 DNS rebinding 防护：代理会按域名自行二次解析，实际连接目标不受本服务校验，仅供临时使用。
      debugWebhookLog(`域名 ${domain} 命中 fake-IP，因 WEBHOOK_ALLOW_FAKE_IP=1 跳过 DoH 真实地址校验并交给代理建连`);
    } else {
      const realResolver = typeof resolveRealAddressesImpl === 'function' ? resolveRealAddressesImpl : resolveRealAddresses;
      let realRaw;
      try {
        realRaw = await waitWithSignal(Promise.resolve().then(() => realResolver(domain, { signal })), signal);
      } catch (err) {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        debugWebhookLog(`域名 ${domain} 的 DoH 真实地址解析失败：${err?.message || String(err)}`);
        throw webhookUrlBlockedError('Webhook 域名真实地址解析失败，已拒绝');
      }
      const realNormalized = normalizeAddressEntries(realRaw);
      if (realNormalized.invalid || !realNormalized.entries.length) {
        debugWebhookLog(`域名 ${domain} 的 DoH 真实地址解析结果无效`);
        throw webhookUrlBlockedError('Webhook 域名真实地址解析失败，已拒绝');
      }
      for (const entry of realNormalized.entries) {
        if (!isPublicAddressEntry(entry)) {
          debugWebhookLog(`域名 ${domain} 经 DoH 解析到受限地址 ${entry.address}，已拒绝`);
          throw webhookUrlBlockedError('Webhook 域名解析到受限网段，已拒绝');
        }
      }
      // 连接固定到 DoH 校验过的真实公网地址，而不是本机 DNS 返回的 198.18/15 占位地址：
      // 避免代理按域名二次解析时被 DNS rebinding/分裂视图绕过 SSRF 校验；Host 头与 TLS SNI 仍使用原域名。
      // 连接已绑定在校验过的地址上，因此无需再查询/校验 AAAA。
      addresses = realNormalized.entries;
    }
  }

  return { url: validUrl, host: domain, addresses };
}

/**
 * 异步校验 Webhook 目标地址，防止 SSRF（回环 / 内网 / 云元数据 / 保留段 / DNS 解析后命中）。
 * 仍然只返回规范化后的 URL 字符串；内部校验结果通过 resolveWebhookTarget 提供给默认传输固定连接。
 * 环境变量 WEBHOOK_ALLOW_PRIVATE_HOSTS=1 或 allowPrivateHosts: true 时跳过网段检查（本地联调用途）。
 */
export async function assertWebhookUrlSafe(url, options = {}) {
  const target = await resolveWebhookTarget(url, options);
  return target.url;
}

/**
 * 通用安全出站目标解析：供媒体下载等其它出站请求复用同一套 SSRF 防护
 * （协议校验、私网/回环/元数据/保留网段拦截、DNS 解析校验、fake-IP 的 DoH 真实地址校验）。
 * 返回 { url, host, addresses }；调用方应拒绝自动跟随重定向。
 */
export async function resolveSafeOutboundTarget(url, options = {}) {
  return resolveWebhookTarget(url, options);
}

export function formatWebhookPayload(channel = 'generic', event = {}) {
  const ch = normalizeWebhookChannel(channel);
  const title = String(event.title || '带货快拍任务通知').trim();
  const status = String(event.status || 'completed').trim();
  const summary = String(event.summary || '').trim();
  const bundlePath = String(event.bundlePath || '').trim();
  const lines = [
    `【带货快拍】${title}`,
    `状态：${status}`,
    summary ? `摘要：${summary}` : '',
    bundlePath ? `交付包路径：${bundlePath}` : '',
  ].filter(Boolean);
  const textBody = lines.join('\n');

  if (ch === 'feishu') {
    return {
      msg_type: 'text',
      content: { text: textBody },
    };
  }
  if (ch === 'wecom') {
    return {
      msgtype: 'markdown',
      markdown: {
        content: `### 【带货快拍】${title}\n> 状态：**${status}**\n${summary ? `> 摘要：${summary}\n` : ''}${bundlePath ? `> 交付包：\`${bundlePath}\`` : ''}`,
      },
    };
  }
  if (ch === 'dingtalk') {
    return {
      msgtype: 'markdown',
      markdown: {
        title: `【带货快拍】${title}`,
        text: `#### 【带货快拍】${title}\n- 状态：${status}\n${summary ? `- 摘要：${summary}\n` : ''}${bundlePath ? `- 交付包：${bundlePath}` : ''}`,
      },
    };
  }
  return {
    source: 'commerce-video-studio',
    title,
    status,
    summary,
    bundlePath: bundlePath || null,
    timestamp: new Date().toISOString(),
  };
}

/** 固定连接地址的 lookup：绝不重新解析 DNS，直接回传已校验的地址列表。 */
function createPinnedLookup(addresses) {
  const pinned = addresses.map((entry) => ({ address: entry.address, family: entry.family }));
  return (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    opts = opts || {};
    const family = Number(opts.family);
    let list = family === 4 || family === 6 ? pinned.filter((entry) => entry.family === family) : pinned;
    if (!list.length) list = pinned;
    if (!list.length) {
      cb(Object.assign(new Error(`Webhook 域名 ${hostname} 没有可固定连接的地址`), { code: 'ENOTFOUND' }));
      return;
    }
    if (opts.all) {
      cb(null, list.map((entry) => ({ address: entry.address, family: entry.family })));
      return;
    }
    cb(null, list[0].address, list[0].family);
  };
}

/** 默认传输：node:http / node:https，不跟随重定向，连接地址固定为已校验地址。 */
function sendHttpRequest(target, body, signal) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(target.url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const options = {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
      signal,
    };
    if (target.addresses?.length) options.lookup = createPinnedLookup(target.addresses);
    const req = transport.request(parsed, options, (res) => {
      res.on('error', (err) => reject(signal?.aborted ? abortErrorFromSignal(signal) : err));
      res.on('end', () => resolve({ status: res.statusCode || 0 }));
      res.resume();
    });
    req.on('error', (err) => reject(signal?.aborted ? abortErrorFromSignal(signal) : err));
    req.end(body);
  });
}

export async function sendWebhookNotification({
  url,
  channel = 'generic',
  event = {},
  dryRun = false,
  timeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS,
  fetchImpl,
  allowPrivateHosts = false,
  lookupImpl,
  resolveRealAddressesImpl,
} = {}) {
  const validUrl = validateWebhookUrl(url);
  const normalizedChannel = normalizeWebhookChannel(channel);
  const payload = formatWebhookPayload(normalizedChannel, event);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      channel: normalizedChannel,
      url: validUrl,
      payload,
    };
  }

  const rawTimeout = Number(timeoutMs);
  const effectiveTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_WEBHOOK_TIMEOUT_MS;
  const body = JSON.stringify(payload);

  // 总超时从进入本函数即开始计时，DNS 校验 / DoH 校验 / HTTP 请求都受同一个 signal 约束
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(webhookTimeoutError(effectiveTimeoutMs)), effectiveTimeoutMs);
  try {
    const target = await resolveWebhookTarget(validUrl, {
      allowPrivateHosts,
      lookupImpl,
      resolveRealAddressesImpl,
      signal: ac.signal,
    });

    if (typeof fetchImpl === 'function') {
      // 仅当调用方显式传入自定义 fetchImpl 时才走 fetch（测试或自定义传输用）；
      // 该路径不会把连接固定到已校验地址，默认传输使用下方 node:http/https + 固定 lookup。
      const res = await waitWithSignal(fetchImpl(target.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        redirect: 'manual',
        signal: ac.signal,
      }), ac.signal);
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          status: res.status,
          error: 'Webhook 返回重定向，已拒绝',
          channel: normalizedChannel,
          url: validUrl,
          payload,
        };
      }
      return {
        ok: res.ok,
        status: res.status,
        channel: normalizedChannel,
        url: validUrl,
        payload,
      };
    }

    const { status } = await waitWithSignal(sendHttpRequest(target, body, ac.signal), ac.signal);
    if (status >= 300 && status < 400) {
      return {
        ok: false,
        status,
        error: 'Webhook 返回重定向，已拒绝',
        channel: normalizedChannel,
        url: validUrl,
        payload,
      };
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      channel: normalizedChannel,
      url: validUrl,
      payload,
    };
  } finally {
    clearTimeout(timer);
  }
}
