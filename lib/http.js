// lib/http.js — 统一请求封装：协议/host 白名单校验 + SSRF 防护 + 默认头
// 约束：仅允许 http/https；发请求前校验 host，拒绝 localhost、环回、私有和保留地址，DNS 解析结果同样校验。
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { BiliError } from './errors.js';
import { getConfig } from './config.js';

export { BiliError };

// B 站相关的域名白名单（按后缀匹配，含子域）
const HOST_SUFFIX_ALLOWLIST = [
  'bilibili.com',   // API
  'bilivideo.com',  // DASH 音视频流 CDN
  'bilivideo.cn',   // 流 CDN 备用
  'hdslb.com',      // 图片/封面静态资源
  'biliapi.net',    // 接口备用域
  'bilibili.tv',
];
const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home'];

// 私有/保留 IPv4 段（含环回、链路本地、组播、未指定）
const RESERVED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
];

// IPv6 只放行全局单播 2000::/3，且排除其中的特殊用途段；其余（未指定/环回/ULA/链路本地/组播…）一律视为保留
const V6_GLOBAL_UNICAST = ['2000::', 3];
const V6_SPECIAL = [
  ['2001::', 23],     // IETF 协议保留（含 Teredo）
  ['2001:db8::', 32], // 文档示例
  ['2002::', 16],     // 6to4（内嵌 IPv4，可能指向内网）
  ['3fff::', 20],     // 文档示例
];

function v4ToInt(ip) {
  const p = String(ip).split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s)) return null;
    const v = Number(s);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function intToV4(n) {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function inCidr(ip, base, bits) {
  const a = v4ToInt(ip), b = v4ToInt(base);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

// IPv6 → BigInt（支持 :: 压缩和末尾内嵌 IPv4，如 ::ffff:127.0.0.1）；不是合法 IPv6 返回 null
export function parseIpv6(ip) {
  let s = String(ip).toLowerCase().split('%')[0]; // 去掉 zone id（fe80::1%eth0）
  if (!s.includes(':')) return null;
  let tail = 0n;
  const lastColon = s.lastIndexOf(':');
  const tailPart = s.slice(lastColon + 1);
  if (tailPart.includes('.')) {
    const v4 = v4ToInt(tailPart);
    if (v4 === null) return null;
    tail = BigInt(v4);
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves[1] ? halves[1].split(':') : [];
  for (const g of [...head, ...rest]) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
  }
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 2 && missing < 0) || (halves.length === 1 && missing !== 0)) return null;
  const groups = halves.length === 2 ? [...head, ...Array(missing).fill('0'), ...rest] : head;
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(parseInt(g, 16));
  return value + tail;
}

function inV6Cidr(value, base, bits) {
  if (bits === 0) return true;
  const shift = BigInt(128 - bits);
  return (value >> shift) === (parseIpv6(base) >> shift);
}

export function isReservedIp(ip) {
  if (net.isIPv4(ip)) return RESERVED_V4.some(([base, bits]) => inCidr(ip, base, bits));
  const value = parseIpv6(ip);
  if (value === null) return true; // 解析不了的一律当作保留
  // IPv4-mapped（::ffff:a.b.c.d）：按内嵌的 IPv4 判断
  if (inV6Cidr(value, '::ffff:0:0', 96)) return isReservedIp(intToV4(Number(value & 0xffffffffn)));
  if (!inV6Cidr(value, ...V6_GLOBAL_UNICAST)) return true;
  return V6_SPECIAL.some(([base, bits]) => inV6Cidr(value, base, bits));
}

// URL 里的 IPv6 字面量带方括号（[::1]），去掉后才能用 net.isIP 判断
function normalizeHost(hostname) {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host.replace(/\.$/, '');
}

// 校验 URL：协议 + host 白名单 + 拒绝保留地址字面量。通过则返回 URL 对象。
export function assertAllowedUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new BiliError(`无效 URL: ${String(raw).slice(0, 200)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BiliError(`协议不允许: ${u.protocol}（仅 http/https）`);
  }
  const host = normalizeHost(u.hostname);
  if (!host) throw new BiliError('URL 缺少 host');
  if (host === 'localhost' || LOCAL_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new BiliError(`host 不允许（本地地址）: ${host}`);
  }
  if (net.isIP(host) && isReservedIp(host)) {
    throw new BiliError(`host 不允许（保留/私有地址）: ${host}`);
  }
  const ok = HOST_SUFFIX_ALLOWLIST.some((s) => host === s || host.endsWith('.' + s));
  if (!ok) throw new BiliError(`host 不在白名单: ${host}`);
  return u;
}

// DNS 解析结果也必须是公网地址（防白名单域名被解析到内网的极端情况）。
// lookupImpl 可注入（测试用）；解析失败统一包成 BiliError，不让系统错误裸露到调用方。
export async function assertPublicResolve(hostname, lookupImpl = lookup) {
  if (net.isIP(hostname)) return;
  let addrs;
  try {
    addrs = await lookupImpl(hostname, { all: true, verbatim: true });
  } catch (e) {
    throw new BiliError(`DNS 解析失败: ${hostname}（${e.code || e.message}）`, 'dns');
  }
  if (!Array.isArray(addrs) || !addrs.length) throw new BiliError(`DNS 解析失败: ${hostname}`, 'dns');
  for (const a of addrs) {
    if (isReservedIp(a.address)) {
      throw new BiliError(`域名解析到保留地址，已拒绝: ${hostname} -> ${a.address}`, 'private-resolve');
    }
  }
}

// ---- 默认请求头 / Cookie ----
// buvid3 缺省随机生成，作为未登录风控兜底；用户可在 config.json 固定
export const COOKIES = {
  buvid3: getConfig().buvid3 || `${randomUUID()}infoc`,
  SESSDATA: getConfig().sessdata,
};

export function cookieHeader() {
  const parts = [`buvid3=${COOKIES.buvid3}`];
  if (COOKIES.SESSDATA) parts.push(`SESSDATA=${COOKIES.SESSDATA}`);
  return parts.join('; ');
}

export const UA = getConfig().userAgent
  || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const BROWSER_HEADERS = {
  'User-Agent': UA,
  Referer: 'https://www.bilibili.com/',
  Origin: 'https://www.bilibili.com',
  Cookie: cookieHeader(),
};

// Node >= 20 默认开启 autoSelectFamily（Happy Eyeballs），但每个地址的建连尝试时限默认只有 250ms。
// 高延迟/跨境网络下 TCP 握手常超过 250ms，全局 fetch 会把每个地址逐个放弃，最终以
// UND_ERR_CONNECT_TIMEOUT 失败（同一网络下 curl / https.get 都正常）。放宽到 3s；
// 只在当前默认值更小时才调整，尊重用户通过 --network-family-autoselection-attempt-timeout 的显式设置。
const CONNECT_ATTEMPT_TIMEOUT_MS = 3000;

export function ensureConnectAttemptTimeout(netModule = net) {
  const { setDefaultAutoSelectFamilyAttemptTimeout: set, getDefaultAutoSelectFamilyAttemptTimeout: get } = netModule;
  if (typeof set !== 'function') return; // 旧版 Node 没有该 API
  if (typeof get === 'function' && get.call(netModule) >= CONNECT_ATTEMPT_TIMEOUT_MS) return;
  set.call(netModule, CONNECT_ATTEMPT_TIMEOUT_MS);
}

ensureConnectAttemptTimeout();

// ---- 受控 fetch ----
const NETWORK_RETRY_DELAYS = [200, 600]; // 首次失败后最多再试 2 次（B 站链路偶发建连超时/重置）
const MAX_JSON_BYTES = 8 * 1024 * 1024;
// 单次请求超时。实测到 B 站的链路平时 0.5–6 秒，但会间歇性慢到 15 秒以上，给足余量；
// 超时不重试（网络真断时重试只是白等），网络层错误才重试。
const REQUEST_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 把 fetch 的底层原因带出来，否则只有一句 "fetch failed"，什么都定位不了
function describeError(e) {
  const cause = e.cause;
  if (!cause) return e.message;
  const attempted = Array.isArray(cause.errors)
    ? cause.errors.map((x) => `${x.code || ''} ${x.address || ''}:${x.port || ''}`.trim())
    : [];
  const detail = [cause.code, cause.message, ...attempted].filter(Boolean).join(' / ');
  return detail ? `${e.message}（${detail}）` : e.message;
}

// 读取响应体并限制大小，防止异常响应把内存撑爆
async function readBodyLimited(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new BiliError(`响应过大: ${declared} 字节（上限 ${maxBytes}）`, 'too-large');
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BiliError(`响应超过 ${maxBytes} 字节上限`, 'too-large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchOnceJson(u, { timeoutMs, headers, fetchImpl }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(u, {
      headers: { ...BROWSER_HEADERS, Accept: 'application/json', ...headers },
      signal: ac.signal,
      redirect: 'manual', // 不跟随重定向：3xx 原样作为 HTTP 状态报出
    });
    const text = await readBodyLimited(res, MAX_JSON_BYTES);
    if (!res.ok) throw new BiliError(`HTTP ${res.status} 来自 ${u.host}`, `http-${res.status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new BiliError(`非 JSON 响应（前 200 字）：${text.slice(0, 200)}`, 'bad-json');
    }
  } catch (e) {
    if (e instanceof BiliError) throw e;
    if (e.name === 'AbortError') throw new BiliError(`请求超时: ${u.host}`, 'timeout');
    throw new BiliError(`请求失败: ${describeError(e)}`, 'network');
  } finally {
    clearTimeout(timer);
  }
}

// 白名单内的受控 fetch（JSON 场景）。只对网络层错误重试；HTTP 状态码和协议/host 校验失败不重试。
// fetchImpl / lookupImpl 可注入（测试用）。
export async function biliFetchJson(url, { timeoutMs = REQUEST_TIMEOUT_MS, headers = {}, fetchImpl = fetch, lookupImpl = lookup } = {}) {
  const u = assertAllowedUrl(url);
  await assertPublicResolve(u.hostname, lookupImpl);
  let lastError;
  for (let attempt = 0; attempt <= NETWORK_RETRY_DELAYS.length; attempt++) {
    if (attempt > 0) await sleep(NETWORK_RETRY_DELAYS[attempt - 1]);
    try {
      return await fetchOnceJson(u, { timeoutMs, headers, fetchImpl });
    } catch (e) {
      if (e.code !== 'network') throw e;
      lastError = e;
    }
  }
  throw lastError;
}

// 供 ffmpeg 使用的流地址校验（CDN host 也在白名单内，校验通过原样返回）
export async function assertStreamUrl(raw) {
  const u = assertAllowedUrl(raw);
  await assertPublicResolve(u.hostname);
  return u.toString();
}
