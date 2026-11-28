import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

/**
 * 出站请求守卫（safe-fetch）——所有出站请求的唯一出口判定（设计 §8.2 第 1 条）：
 * 仅 http/https；拒绝 localhost/环回/私有/链路本地/保留地址与 IP 字面量；
 * 部署 API 域名白名单直通。
 *
 * `NODE_ENV=test` 且显式传 allowPrivateBypass: true 时放行私有地址
 * （本地 mock server 注入用；仅测试进程生效，生产误用无效）。
 */

const DEPLOY_API_HOSTS = new Set([
  "api.cloudflare.com",
  "api.vercel.com",
  "api.deno.com",
]);

export class SafeFetchError extends Error {
  constructor(message) {
    super(message);
    this.name = "SafeFetchError";
    this.code = "safe_fetch_blocked";
  }
}

function isPrivateIPv4(host) {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10/8
    a === 127 || // 127/8 环回
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10 CGNAT（保留段）
    (a === 169 && b === 254) || // 169.254/16 链路本地
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12
    (a === 192 && b === 168) || // 192.168/16
    (a === 192 && b === 0) || // 192.0.0/24 与 192.0.2/24（TEST-NET）
    (a === 198 && (b === 18 || b === 19)) || // 198.18/15 基准测试保留
    (a === 198 && b === 51) || // 198.51.100/24 TEST-NET
    (a === 203 && b === 0) // 203.0.113/24 TEST-NET
  );
}

function isReservedIPv6(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // IPv4-mapped / 环回 / 未指定 / 链路本地 / ULA（fc00::/7）等：取前两个 hextet 判断
  const first = host.split(":")[0];
  if (host === "::" || host === "::1") return true;
  if (host.startsWith("::ffff:")) return true; // IPv4-mapped（含映射的私网/环回）
  if (host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) return true; // fe80::/10
  if (first.startsWith("fc") || first.startsWith("fd")) return true; // fc00::/7 ULA
  if (first.startsWith("ff")) return true; // 组播
  if (host.startsWith("2001:db8")) return true; // 文档保留段
  if (host.startsWith("::/")) return true;
  return false;
}

/**
 * 校验 URL 是否允许出站。返回 { ok, reason }。
 */
export function checkOutboundUrl(rawUrl, { allowPrivateBypass = false } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "URL 无法解析" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "仅允许 http/https 协议" };
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  // 部署 API 域白名单直通
  if (DEPLOY_API_HOSTS.has(hostname)) return { ok: true, reason: null };

  const bypass = allowPrivateBypass && process.env.NODE_ENV === "test";

  // localhost 域
  if (!bypass && (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "localhost.localdomain")) {
    return { ok: false, reason: "拒绝 localhost 地址" };
  }
  // IP 字面量
  const ipv = isIP(hostname.replace(/^\[|\]$/g, ""));
  if (ipv === 4) {
    if (!bypass && isPrivateIPv4(hostname)) return { ok: false, reason: "拒绝私有/保留地址" };
  } else if (ipv === 6) {
    if (!bypass && isReservedIPv6(hostname)) return { ok: false, reason: "拒绝保留 IPv6 地址" };
  }
  return { ok: true, reason: null };
}

/**
 * 域名解析后再校验一次：防止公网域名被 DNS 解析到环回/私有/保留地址。
 * 仅做解析前检查；不改变 fetch 的连接目标，但能挡掉常见 SSRF 解析绕过。
 *
 * `lookupFn` 是单测注入点：fake-ip 环境（本机所有域名解析到 198.18.0.0/15）
 * 下用真实 DNS 验不了「解析到私网」这一支，测试传假解析结果进来。
 */
const DNS_CACHE_TTL_MS = 60_000;
const DNS_CACHE_MAX = 512;
const publicDnsCache = new Map();

export function clearPublicDnsCacheForTest() {
  publicDnsCache.clear();
}

export async function assertResolvedPublicHost(rawUrl, { lookupFn = lookup } = {}) {
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIP(host.replace(/^\[|\]$/g, ""))) return;

  const useCache = lookupFn === lookup;
  const now = Date.now();
  if (useCache) {
    const cached = publicDnsCache.get(host);
    if (cached && cached.expiresAt > now) {
      return;
    }
    if (cached) publicDnsCache.delete(host);
  }

  let addresses;
  try {
    addresses = await lookupFn(host, { all: true });
  } catch {
    throw new SafeFetchError(`域名解析失败：${host}`);
  }
  for (const entry of addresses) {
    if (entry.family === 4 && isPrivateIPv4(entry.address)) {
      throw new SafeFetchError(`域名解析到私有/环回地址：${host}`);
    }
    if (entry.family === 6 && isReservedIPv6(entry.address)) {
      throw new SafeFetchError(`域名解析到保留 IPv6 地址：${host}`);
    }
  }
  if (useCache && Array.isArray(addresses) && addresses.length > 0) {
    if (publicDnsCache.size >= DNS_CACHE_MAX) {
      const oldestKey = publicDnsCache.keys().next().value;
      if (oldestKey !== undefined) publicDnsCache.delete(oldestKey);
    }
    publicDnsCache.set(host, { expiresAt: now + DNS_CACHE_TTL_MS });
  }
}

/**
 * safe-fetch：fetch 包装，出站前校验 URL。与 direct-fetch/relays-client 之外的任何
 * 模块都不得直接调用全局 fetch（硬约束 9 出站通道封闭性）。
 *
 * ★ 本函数只校验**首个** URL，然后把请求交给全局 fetch（默认 redirect: "follow"），
 *   302 的目标**不做二次校验**。因此 URL 来自请求方（用户可控）时必须用
 *   `safeFetchValidatedRedirects`——本函数不复检重定向目标。
 *
 * 测试旁路：NODE_ENV=test 进程内自动放行本地 mock 地址（设计 §9——旁路仅测试进程生效，
 * 生产进程 NODE_ENV != test 时无论传什么都不放行）。
 */
export async function safeFetch(rawUrl, init = {}, { allowPrivateBypass = false } = {}) {
  const testEnv = process.env.NODE_ENV === "test";
  const check = checkOutboundUrl(rawUrl, { allowPrivateBypass: testEnv });
  if (!check.ok) throw new SafeFetchError(check.reason);
  if (!testEnv) await assertResolvedPublicHost(rawUrl);
  return fetch(rawUrl, init);
}

/** 这些请求头在 301/302/303 把方法改回 GET 时必须一并丢掉（fetch 规范口径）。 */
const BODY_HEADER_NAMES = [
  "content-encoding",
  "content-language",
  "content-location",
  "content-type",
  "content-length",
];

/** 跨源跳转时不能带过去的凭据类请求头。 */
const CREDENTIAL_HEADER_NAMES = ["authorization", "cookie", "proxy-authorization"];

/** 重定向状态码（fetch 规范里会被跟随的集合）。 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function originOf(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "";
  }
}

/**
 * 逐跳校验重定向的 fetch——**URL 来自请求方时唯一允许的取数通道**。
 *
 * safeFetch 只校验首个 URL，原生 fetch 默认跟随 302 且不复检；对「替用户抓任意
 * URL」的路径（如 Quick 的远程图片）这意味着公网地址 302 跳内网 / 回环 / 云
 * 元数据地址能把内网资源取回来。本函数用 redirect: "manual" 自己跟跳，每一跳
 * 都重新校验，然后才发请求。
 *
 * 语义（对齐 fetch 规范 / 浏览器与 Go http.Client 的共同惯例）：
 *   · 每一跳 `validateUrl(url, { allowPrivateBypass })`（默认 checkOutboundUrl），
 *     不通过抛 SafeFetchError（沿用现有错误码与文案）；
 *   · 303：非 GET/HEAD 一律改 GET；301 / 302 在方法为 POST 时改 GET
 *     （抓取库惯例）；两种情况都丢掉 body 与 body 相关请求头；
 *     307 / 308：保留方法与 body；
 *   · 跨源跳转丢掉 authorization / cookie / proxy-authorization（用 Headers 操作）；
 *   · location 按相对 URL 解析；最多跟 maxRedirects 跳，超过抛错；
 *   · allowPrivateBypass **只在 NODE_ENV=test 且显式传 true 时**生效（不自动旁路）；
 *     非 test 环境每跳都跑 assertResolvedPublicHost（与 safeFetch 同一做法）。
 *
 * @param {string} rawUrl
 * @param {object} [init] fetch init（method / headers / body / signal / …）
 * @param {object} [opts]
 * @param {number} [opts.maxRedirects] 最多跟随几跳（默认 5）
 * @param {typeof fetch} [opts.fetchImpl] 单测注入
 * @param {(url:string, opts:{allowPrivateBypass:boolean}) => ({ok:boolean, reason:string|null}|Promise)} [opts.validateUrl]
 * @param {boolean} [opts.allowPrivateBypass] 仅测试进程 + 显式传 true 时放行私有地址
 * @returns {Promise<Response>} 最后一跳的响应
 */
export async function safeFetchValidatedRedirects(rawUrl, init = {}, {
  maxRedirects = 5,
  fetchImpl = fetch,
  validateUrl = checkOutboundUrl,
  allowPrivateBypass = false,
} = {}) {
  const testEnv = process.env.NODE_ENV === "test";
  // 显式传参 + 测试进程才放行；非 test 进程无论传什么都不放行（checkOutboundUrl
  // 内部还有同样的守卫，这里是双保险）。
  const bypass = allowPrivateBypass === true && testEnv;

  let url = String(rawUrl);
  let method = String(init?.method || "GET").toUpperCase();
  let body = init?.body;
  const headers = new Headers(init?.headers || {});
  let hops = 0;

  for (;;) {
    const check = await validateUrl(url, { allowPrivateBypass: bypass });
    if (!check || check.ok !== true) {
      throw new SafeFetchError((check && check.reason) || "URL 无法出站");
    }
    // 与 safeFetch 同一做法：非测试环境对域名再做一次解析后校验。
    if (!testEnv) await assertResolvedPublicHost(url);
    if (init?.signal?.aborted) {
      // 与 fetch 自身一致：已取消的 signal 不发起请求。
      throw init.signal.reason ?? new Error("请求已取消");
    }

    // 307/308 之外的跳转若改变方法，body 会被丢掉；这里先记下当前 body 供 307/308 复用。
    // 每跳克隆一份 headers：fetch 实现（含注入的假实现）可能在调用后才读它，
    // 共享同一个可变 Headers 会让前一跳「看到」后续跳转的删除。
    const hopInit = { ...init, method, headers: new Headers(headers), body, redirect: "manual" };
    if (method === "GET" || method === "HEAD") {
      delete hopInit.body;
    }
    const res = await fetchImpl(url, hopInit);

    const status = Number(res?.status);
    const location = res?.headers && typeof res.headers.get === "function"
      ? res.headers.get("location")
      : null;
    if (!REDIRECT_STATUSES.has(status) || !location) return res;

    if (hops >= maxRedirects) {
      try { await res.body?.cancel?.(); } catch { /* 已结束 */ }
      throw new SafeFetchError(`重定向次数超过上限（${maxRedirects}）`);
    }
    hops += 1;

    let nextUrl;
    try {
      nextUrl = new URL(location, url).toString();
    } catch {
      throw new SafeFetchError("重定向 Location 无法解析");
    }
    // 释放中间响应（manual 模式下不取消会占着连接）。
    try { await res.body?.cancel?.(); } catch { /* 已结束 */ }

    if (status === 303) {
      // 303：非 GET/HEAD 一律改 GET（HEAD 保持）。
      if (method !== "GET" && method !== "HEAD") method = "GET";
      body = undefined;
      for (const name of BODY_HEADER_NAMES) headers.delete(name);
    } else if ((status === 301 || status === 302) && method === "POST") {
      // 301/302：只有 POST 改 GET（fetch 规范；其它方法保留）。
      method = "GET";
      body = undefined;
      for (const name of BODY_HEADER_NAMES) headers.delete(name);
    }
    // 307 / 308：方法与 body 原样保留（无动作）。

    if (originOf(nextUrl) !== originOf(url)) {
      for (const name of CREDENTIAL_HEADER_NAMES) headers.delete(name);
    }
    url = nextUrl;
  }
}
