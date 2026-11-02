import { safeFetch } from "../net/safe-fetch.js";
import { socksFetch, isSocksUrl } from "../net/socks.js";

/**
 * 中继 HTTP 客户端（设计 §7.1）：出站请求 → 中继请求的映射。
 * 与 net/direct-fetch.js 并列的两个唯一出站通道之一（出站通道封闭性，硬约束 9）。
 *
 * 两种通道形态（2026-10-27 起）：
 *   · HTTP 中继（vps / cloudflare / vercel / deno / custom）：x-relay-* 协议转发
 *   · SOCKS5（type=socks 或 url 为 socks5://）：SOCKS 隧道直连目标，无 x-relay 协议；
 *     token 字段复用为「出口 IP 绑定」的语义不适用，仅作展示。
 */

/** 该 relay 是否为 SOCKS5 通道。 */
export function isSocksRelay(relay) {
  return relay?.type === "socks" || isSocksUrl(relay?.url);
}

/**
 * 构造中继请求头：
 * - x-relay-target: 上游 origin（无尾部斜杠）
 * - x-relay-path: 出站请求的 pathname + search（保证以 / 开头）
 * - x-relay-token: 该 relay 记录的 RELAY_TOKEN（若有）
 * - x-relay-ip: 账号绑定的出口 IP（VPS 中继按此选择 localAddress）
 */
export function buildRelayHeaders(relay, outboundUrl, extraHeaders = {}) {
  const outbound = new URL(outboundUrl);
  const headers = new Headers(extraHeaders);
  headers.set("x-relay-target", outbound.origin);
  headers.set("x-relay-path", outbound.pathname + outbound.search);
  if (relay?.token) headers.set("x-relay-token", relay.token);
  if (relay?.ip) headers.set("x-relay-ip", String(relay.ip));
  return headers;
}

/** 拼中继请求 URL：relay.url + 出站请求的 pathname + search（§7.1） */
export function buildRelayUrl(relay, outboundUrl) {
  const base = String(relay.url).replace(/\/+$/, "");
  const outbound = new URL(outboundUrl);
  return `${base}${outbound.pathname}${outbound.search}`;
}

/**
 * relayFetch：经中继发出站请求。redirect: "manual"（§8.2 第 9 条），
 * 非 GET/HEAD 时 body 透传 + duplex half。
 * HTTP 中继的 relay URL 本身仍经 safe-fetch 校验；SOCKS 通道对目标直接 CONNECT。
 */
export async function relayFetch(relay, outboundUrl, init = {}) {
  if (isSocksRelay(relay)) {
    const method = String(init.method || "GET").toUpperCase();
    const socksInit = { ...init, method, redirect: "manual" };
    if (method !== "GET" && method !== "HEAD" && init.body) {
      socksInit.body = init.body;
      socksInit.duplex = "half";
    }
    return socksFetch(outboundUrl, socksInit, relay.url);
  }
  const method = String(init.method || "GET").toUpperCase();
  const headers = buildRelayHeaders(relay, outboundUrl, init.headers || {});
  const relayUrl = buildRelayUrl(relay, outboundUrl);
  const relayInit = {
    ...init,
    method,
    headers,
    redirect: "manual",
  };
  if (method !== "GET" && method !== "HEAD" && init.body) {
    relayInit.body = init.body;
    relayInit.duplex = "half";
  }
  return safeFetch(relayUrl, relayInit);
}
