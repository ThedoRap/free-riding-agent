/**
 * 共享中继核心逻辑（平台无关纯函数 + 源码文本生成，设计 §4.1）。
 *
 * 三个导出：
 * 1. `CORE_SOURCE` —— **自包含源码字符串**（部署产物无法 require 本地模块），
 *    被三平台模板生成器嵌入。
 * 2. `buildPlatformEntry(platform, relayToken)` —— 平台入口薄包装源码。
 * 3. `makeRelayCore()` —— 行为版工厂（T5 行为级测试 + 本地 probe 用）：
 *    返回 `handleRequest(request, env)`，所有转发调用先经
 *    `resolveVerifiedTarget()`（协议/白名单/私网三闸）后才产生可请求的 URL。
 *
 * 安全清单（硬约束 3 + SSRF 纵深防御）：
 * ① 仅 http/https；② 主机白名单（内域 + CPA 登录出海域，转发前对 hostname 复核）；
 * ③ 拒绝 IP 字面量/userinfo/localhost/环回/私有/链路本地/保留地址；
 * ④ RELAY_TOKEN 时序安全比较（SHA-256 后常量时间比较）；⑤ 错误固定文案
 * 400 invalid target / 403 unauthorized / 413 payload too large / 502 upstream
 * unreachable（无 error.message）；⑥ redirect: "manual"（防 3xx 跳内网）。
 * 头处理：转发前剥除 x-relay-target / x-relay-path / x-relay-token / host 四头（硬约束 4）。
 */

export const MAX_BODY_BYTES = 25 * 1024 * 1024;

// 白名单唯一来源：行为版直接引用，源码版在下方内联同一份数组。
import { ALLOWED_TARGET_HOSTS, TARGET_PATH_PREFIXES, validateTargetPath } from "./target-policy.js";

// ---------------------------------------------------------------------------
// 源码文本版（部署产物内嵌）——行为版必须与它逐条同构（T5 双覆盖）
// ---------------------------------------------------------------------------

/**
 * 白名单内联进 CORE_SOURCE。
 *
 * 此前这里是一份**手抄副本**，与 target-policy.js 各自维护；扩白名单时
 * 只要有一处漏改，部署出去的中继就会把该渠道的聊天一律 400 —— 而且这个
 * 失败模式发生在「代码看起来改完了」之后，极难排查。
 * 改为由 ALLOWED_TARGET_HOSTS 生成后，两者结构上不可能再分叉。
 *
 * 用 JSON.stringify 而不是 join(",")：域名全为 ASCII，但走 JSON 序列化能
 * 顺带把引号/转义处理干净，也不会因为域名里出现意外字符而破坏源码字符串。
 */
const ALLOWED_TARGET_HOSTS_LITERAL = JSON.stringify(ALLOWED_TARGET_HOSTS);
const TARGET_PATH_PREFIXES_LITERAL = JSON.stringify(TARGET_PATH_PREFIXES);

export const CORE_SOURCE = String.raw`
"use strict";
var ALLOWED_TARGET_HOSTS = ${ALLOWED_TARGET_HOSTS_LITERAL};
// 高危域的 path 前缀约束（见 target-policy.js 的 TARGET_PATH_PREFIXES 注释）
var TARGET_PATH_PREFIXES = ${TARGET_PATH_PREFIXES_LITERAL};
var IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
var MAX_BODY_BYTES = ${MAX_BODY_BYTES};

// 高危域只放行指定 path 前缀；未配置约束的域放行任意绝对路径。
function pathAllowed(hostname, relayPath) {
  var prefixes = TARGET_PATH_PREFIXES[hostname];
  if (!prefixes) return true;
  for (var i = 0; i < prefixes.length; i++) {
    var p = prefixes[i];
    if (relayPath === p || relayPath.indexOf(p + "/") === 0 || relayPath.indexOf(p + "?") === 0) return true;
  }
  return false;
}

// RELAY_TOKEN 时序安全比较：对两边各做 SHA-256，再常量时间逐字节异或累加
// （Web Crypto 没有 timingSafeEqual，三平台均支持 crypto.subtle.digest）。
async function constantTimeEqual(a, b) {
  var enc = new TextEncoder();
  var da = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(a))));
  var db = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(b))));
  var diff = 0;
  for (var i = 0; i < da.length; i++) diff |= da[i] ^ db[i];
  return diff === 0;
}

// 私有/保留 IPv4：0/8、10/8、127/8、100.64/10、169.254/16、172.16/12、
// 192.168/16、192.0.0/24、192.0.2/24、198.18/15、198.51.100/24、203.0.113/24
function isPrivateIPv4(host) {
  var parts = host.split(".");
  if (parts.length !== 4) return false;
  var nums = [];
  for (var i = 0; i < 4; i++) { var n = +parts[i]; if (!(n >= 0 && n <= 255)) return false; nums.push(n); }
  var a = nums[0], b = nums[1];
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0);
}

// IPv6 保留段：环回 ::1、未指定 ::、IPv4-mapped ::ffff:/96、链路本地 fe80::/10、
// ULA fc00::/7、组播 ff00::/8、文档段 2001:db8::/32
function isReservedIPv6(hostname) {
  var host = hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (host === "::" || host === "::1") return true;
  if (host.indexOf("::ffff:") === 0) return true;
  var first = host.split(":")[0];
  if (first.indexOf("fe8") === 0 || first.indexOf("fe9") === 0 || first.indexOf("fea") === 0 || first.indexOf("feb") === 0) return true;
  if (first.indexOf("fc") === 0 || first.indexOf("fd") === 0) return true;
  if (first.indexOf("ff") === 0) return true;
  if (host.indexOf("2001:db8") === 0) return true;
  return false;
}

// 白名单 + SSRF 三闸（协议、userinfo、IP/私网形态）。唯一放行点：
// 返回 verifiedUrl 后才允许发起转发请求。
function resolveVerifiedTarget(target, relayPath) {
  if (typeof target !== "string" || !target) return null;
  var url;
  try { url = new URL(target); } catch (e) { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  var hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname === "localhost" || hostname.indexOf(".localhost") !== -1) return null;
  if (IPV4_RE.test(hostname)) return null;              // IPv4 字面量一律拒绝
  if (hostname.indexOf(":") !== -1 && isReservedIPv6(hostname)) return null; // IPv6 保留段
  if (ALLOWED_TARGET_HOSTS.indexOf(hostname) === -1) return null;            // 白名单硬闸
  if (typeof relayPath !== "string" || relayPath.charAt(0) !== "/") return null;
  // 反斜杠 path 拒绝。注意本段位于 String.raw 模板内：源码里写的转义会**原样**
  // 输出到生成的中继源码，所以这里必须按「生成后的样子」来写。
  //
  // 2026-11-04 修正：此前这里写成四个反斜杠，String.raw 原样输出后变成源码里的
  // 两个反斜杠，导致生成的中继只拒绝「双反斜杠开头」，单反斜杠 path 被放行——
  // 与另外两份实现（行为版 startsWith、vps-relay.py 的 startswith）分歧。
  if (relayPath.indexOf("//") === 0 || relayPath.indexOf("\\") === 0) return null;
  if (!pathAllowed(hostname, relayPath)) return null;   // 高危域 path 前缀约束
  return url.origin + relayPath; // 已验证的可请求目标（origin + 校验过的 path）
}

// 错误响应统一带 x-relay-error 头，便于调用方区分「中继拒绝」与「上游业务错误」。
// 没有这个头时，中继的 400 invalid target 与上游的 400 参数错误无法区分，
// 使用者会把「中继白名单是旧实例」误判成「模型参数不对」。
function jsonError(status, message) {
  return new Response(JSON.stringify({ error: message }), {
    status: status,
    headers: { "content-type": "application/json", "x-relay-error": message },
  });
}

async function handleRequest(request, env) {
  var target = request.headers.get("x-relay-target");
  var relayPath = request.headers.get("x-relay-path") || "/";

  if (!target) return jsonError(400, "invalid target");

  // RELAY_TOKEN 共享密钥：env 提供（CF/Vercel 绑定）或嵌入常量（Deno）时强制校验
  var expected = (env && env.RELAY_TOKEN) || "";
  if (expected) {
    var provided = request.headers.get("x-relay-token") || "";
    if (!(await constantTimeEqual(provided, expected))) return jsonError(403, "unauthorized");
  }

  // 转发前唯一放行点：resolveVerifiedTarget 未返回 URL 一律 400
  var verifiedUrl = resolveVerifiedTarget(target, relayPath);
  if (!verifiedUrl) return jsonError(400, "invalid target");

  var headers = new Headers(request.headers);
  headers.delete("x-relay-target");
  headers.delete("x-relay-path");
  headers.delete("x-relay-token");
  headers.delete("host");

  var init = {
    method: request.method,
    headers: headers,
    redirect: "manual", // 防目标 3xx 跳内网绕白名单（纵深防御）
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    var length = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
      return jsonError(413, "payload too large");
    }
    init.body = request.body;
    init.duplex = "half";
  }

  try {
    var response = await fetch(verifiedUrl, init); // verifiedUrl 已过白名单/私网三闸
    return new Response(response.body, {
      status: response.status,
      headers: response.headers,
    });
  } catch (error) {
    return jsonError(502, "upstream unreachable");
  }
}
`.trimStart();

// 平台入口薄包装（拼在 CORE_SOURCE 之后）
export const CF_ENTRY_SOURCE = String.raw`
export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env);
  },
};
`.trimStart();

export const VERCEL_ENTRY_SOURCE = String.raw`
export const config = { runtime: "edge" };

export default async function handler(req) {
  return handleRequest(req, { RELAY_TOKEN: globalThis.RELAY_TOKEN_ENV });
}
`.trimStart();

export function denoEntrySource(relayToken) {
  // Deno 注入方式（复核修订 §4.2 注）：RELAY_TOKEN 生成期以常量字面量嵌入 main.ts。
  return `const RELAY_TOKEN = ${JSON.stringify(relayToken)};\n\n` + String.raw`Deno.serve(async (request) => {
  return handleRequest(request, { RELAY_TOKEN });
});
`.trimStart();
}

// ---------------------------------------------------------------------------
// 行为版工厂（与 CORE_SOURCE 逐条同构；本地 T5 测试与 probe 用）
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";

export function makeRelayCore() {
  const constantTimeEqual = (a, b) => {
    const da = createHash("sha256").update(String(a)).digest();
    const db = createHash("sha256").update(String(b)).digest();
    return da.equals(db);
  };

  const isPrivateIPv4 = (host) => {
    const parts = host.split(".");
    if (parts.length !== 4) return false;
    const nums = [];
    for (const p of parts) {
      const n = Number(p);
      if (!Number.isInteger(n) || n < 0 || n > 255) return false;
      nums.push(n);
    }
    const [a, b] = nums;
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  };

  const isReservedIPv6 = (hostname) => {
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "::" || host === "::1") return true;
    if (host.startsWith("::ffff:")) return true;
    const first = host.split(":")[0];
    if (/^fe[89ab]/.test(first)) return true;
    if (first.startsWith("fc") || first.startsWith("fd") || first.startsWith("ff")) return true;
    if (host.startsWith("2001:db8")) return true;
    return false;
  };

  // 转发前唯一放行点（与源码版 resolveVerifiedTarget 同构）
  const resolveVerifiedTarget = (target, relayPath) => {
    if (typeof target !== "string" || target.length === 0) return null;
    let url;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (hostname === "localhost" || hostname.includes(".localhost")) return null;
    if (/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(hostname)) return null;
    if (hostname.includes(":") && isReservedIPv6(hostname)) return null;
    if (!ALLOWED_TARGET_HOSTS.includes(hostname)) return null;
    if (typeof relayPath !== "string" || !relayPath.startsWith("/")) return null;
    if (relayPath.startsWith("//") || relayPath.startsWith("\\")) return null;
    if (!validateTargetPath(hostname, relayPath)) return null;  // 高危域 path 前缀约束
    return url.origin + relayPath;
  };

  /**
   * 处理一次中继请求。`doFetch` 为转发出口（测试注入 mock 上游；
   * 生产注入 (url, init) => fetch(url, init)——url 一律来自 resolveVerifiedTarget）。
   */
  return async function handleRequest(request, env = {}, doFetch = defaultFetch) {
    const target = request.headers.get("x-relay-target");
    const relayPath = request.headers.get("x-relay-path") || "/";

    const jsonError = (status, message) =>
      new Response(JSON.stringify({ error: message }), {
        status,
        // 与源码版同构：带 x-relay-error，供调用方区分中继拒绝与上游错误
        headers: { "content-type": "application/json", "x-relay-error": message },
      });

    if (!target) return jsonError(400, "invalid target");

    const expected = env?.RELAY_TOKEN || "";
    if (expected) {
      const provided = request.headers.get("x-relay-token") || "";
      if (!constantTimeEqual(provided, expected)) return jsonError(403, "unauthorized");
    }

    const verifiedUrl = resolveVerifiedTarget(target, relayPath);
    if (!verifiedUrl) return jsonError(400, "invalid target");

    const headers = new Headers(request.headers);
    headers.delete("x-relay-target");
    headers.delete("x-relay-path");
    headers.delete("x-relay-token");
    headers.delete("host");

    const init = { method: request.method, headers, redirect: "manual" };
    if (request.method !== "GET" && request.method !== "HEAD") {
      const length = Number(request.headers.get("content-length") || "0");
      if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
        return jsonError(413, "payload too large");
      }
      init.body = request.body;
      init.duplex = "half";
    }

    try {
      const response = await doFetch(verifiedUrl, init); // verifiedUrl 已过三闸
      return new Response(response.body, { status: response.status, headers: response.headers });
    } catch {
      return jsonError(502, "upstream unreachable");
    }
  };
}

function defaultFetch(url, init) {
  return fetch(url, init);
}
