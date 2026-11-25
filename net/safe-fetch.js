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
export async function assertResolvedPublicHost(rawUrl, { lookupFn = lookup } = {}) {
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIP(host.replace(/^\[|\]$/g, ""))) return;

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
}

/**
 * safe-fetch：fetch 包装，出站前校验 URL。与 direct-fetch/relays-client 之外的任何
 * 模块都不得直接调用全局 fetch（硬约束 9 出站通道封闭性）。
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
