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
 * 判断响应是否来自**中继自身**的拒绝（而非上游的业务错误）。
 *
 * 为什么要区分（2026-11-04 全渠道扩白名单时踩到）：
 * 中继白名单是**部署期固化**的——已部署的 CF/Vercel/Deno/VPS 实例不会因为
 * 这里改了 target-policy.js 就自动放行新域名。旧实例遇到新渠道的聊天请求
 * 会回 `400 {"error":"invalid target"}`，而这与上游的「请求被拒」在状态码
 * 上完全撞车，会被误判成「模型参数不对 / 账号被风控」，排查方向全错。
 *
 * 判定依据是中继错误响应上的 `x-relay-error` 头（本次新增，见
 * templates/relay-worker-core.js 的 jsonError 与 vps-relay.py 的 json_response）。
 * 旧实例没有这个头，因此对旧实例只能靠 body 文案做**软提示**（不影响控制流）——
 * 见 isLikelyOldRelayRejection() 与 gateway/upstream.js 的日志分支。
 */
export function isRelayRejection(response) {
  if (!response) return false;
  if (![400, 403].includes(response.status)) return false;
  return Boolean(response.headers.get("x-relay-error"));
}

/**
 * 把中继拒绝翻译成人话，附上「大概率是旧实例没重新部署」的提示。
 * @param {string} relayName 中继名称，仅用于提示文案。
 */
export function relayRejectionHint(relayName = "该中继") {
  return `中继「${relayName}」拒绝了目标域名（invalid target）。`
    + "通常是因为已部署的中继实例白名单是旧的——白名单在部署时固化，"
    + "新增渠道需要到「中继」页重新部署该中继，旧实例不会自动更新。";
}

/**
 * 旧版中继（无 x-relay-error 头）的错误文案特征。
 *
 * 仅供 **排障日志** 使用，不参与控制流：旧实例的 400 与上游 400 无法可靠区分
 * （上游也可能返回同样字样的 json），拿它做分支会误判。真正的判定走
 * isRelayRejection()（看头）。
 */
export const RELAY_ERROR_MESSAGES = ["invalid target", "invalid path", "ip not allowed", "forbidden", "unauthorized"];

/**
 * 软提示：本次经中继发出、上游回了 400/403、且响应体文案像中继的自有错误，
 * 但**没有** x-relay-error 头 —— 大概率是旧实例（白名单固化在部署期）。
 *
 * 只用于在日志里补一句「疑似旧中继，建议重新部署」，返回值不改变任何分流。
 *
 * @param {object|null} relay 本次使用的中继记录（null 表示直连，直接返回 false）
 * @param {number} status 上游状态码
 * @param {string} message 已读出的错误文案
 */
export function isLikelyOldRelayRejection(relay, status, message) {
  if (!relay) return false;
  if (status !== 400 && status !== 403) return false;
  const text = String(message || "").toLowerCase();
  return RELAY_ERROR_MESSAGES.some((needle) => text.includes(needle));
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
