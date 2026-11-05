import { directFetch } from "../net/direct-fetch.js";
import { relayFetch, isRelayRejection, relayRejectionHint } from "../relays/client.js";
import { getRelay } from "../store/relays-store.js";
import { logInfo, logWarn } from "./logbuf.js";

/**
 * 生图 / 搜索这类「非对话」自定义渠道的通用转发器（2026-11-05）。
 *
 * 与 callCustomUpstream（gateway/upstream.js）的区别：
 *   · 不解析 SSE、不改写 body 的 stream 字段、不做协议转换 —— 上游响应原样透传；
 *   · 端点路径由 kind + 渠道 endpoint 覆盖决定，而不是固定 /chat/completions；
 *   · 支持 multipart 原始字节透传（/v1/images/edits）。
 * 相同点：多密钥按顺序重试、渠道级中继优先、中继拒绝单独判语义。
 */

export const DEFAULT_ENDPOINT_PATHS = {
  image: "/images/generations",
  search: "/search",
};

export class EndpointError extends Error {
  constructor(status, code, message, diagnostic = null) {
    super(message);
    this.name = "EndpointError";
    this.status = status;
    this.code = code;
    this.diagnostic = diagnostic;
  }
}

/**
 * 拼出上游 URL。
 * - 渠道配了 endpoint（可含查询串）→ 用它，相对路径自动补前导 `/`；
 * - 否则用调用方给的默认路径（生图 /images/generations、搜索 /search）；
 * - Base URL 已经以目标路径结尾时不再重复拼接（用户常把完整 URL 填进 Base URL）；
 * - 入站查询串（GET 搜索）追加到目标后，已有查询串时用 `&` 连接。
 */
export function buildEndpointUrl(channel, { kind = "chat", path = "", search = "" } = {}) {
  const base = String(channel?.baseUrl || "").replace(/\/+$/, "");
  const explicit = String(channel?.endpoint || "").trim();
  let target = explicit || path || DEFAULT_ENDPOINT_PATHS[kind] || "";
  // 端点只能是相对路径：绝对 URL 会绕过 baseUrl 的 SSRF 校验，这里直接忽略
  if (/^http/i.test(target)) {
    logWarn("gateway", `自定义渠道端点被忽略（只允许相对路径）：${target}`);
    target = "";
  }
  if (target && !target.startsWith("/")) target = `/${target}`;

  let url;
  if (!target) url = base;
  else if (base.toLowerCase().endsWith(target.toLowerCase())) url = base;
  else url = `${base}${target}`;
  return appendSearch(url, search);
}

function appendSearch(url, search) {
  const qs = String(search || "").replace(/^\?/, "");
  if (!qs) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${qs}`;
}

/**
 * 鉴权头。
 *   bearer   → Authorization: Bearer <key>
 *   x-api-key→ x-api-key: <key>
 *   custom   → <authHeader>: <key>（Brave 的 X-Subscription-Token 之类）
 */
export function authHeadersFor(channel, apiKey) {
  if (!apiKey) return {};
  if (channel.auth === "x-api-key") return { "x-api-key": apiKey };
  if (channel.auth === "custom") {
    const name = String(channel.authHeader || "").trim();
    return name ? { [name]: apiKey } : { Authorization: apiKey };
  }
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * 渠道级中继解析：渠道绑定 → 全局默认 → 直连；演示中继（mock）不参与真实转发。
 * 与 gateway/upstream.js 的 resolveAccountRelay 同口径（自定义渠道没有账号层）。
 */
export async function resolveChannelRelay(channel, globalRelay = null) {
  let relay = globalRelay || null;
  if (channel?.relayId) {
    try {
      const selected = await getRelay(channel.relayId);
      if (selected && selected.enabled !== false) relay = selected;
    } catch {
      // 中继存储不可读时退回全局中继
    }
  }
  if (!relay) return null;
  if (relay.mock === true) {
    logWarn("relay", `中继 ${relay.id || relay.url} 是演示数据，本次直连`);
    return null;
  }
  return relay;
}

/**
 * 转发一次请求，返回 { status, headers, body(Buffer), relay, keyIndex, keyCount }。
 * 多密钥：401/403/429/402/5xx 换下一把；其它 4xx 属请求级错误，直接返回上游响应。
 */
export async function forwardCustomEndpoint({
  channel,
  url,
  method = "POST",
  headers = {},
  bodyBuffer = null,
  timeoutMs = 300_000,
  globalRelay = null,
}) {
  const relay = await resolveChannelRelay(channel, globalRelay);
  const doFetch = relay
    ? (u, init) => relayFetch(relay, u, init)
    : (u, init) => directFetch(u, init);

  const keyEntries = Array.isArray(channel.apiKeys) && channel.apiKeys.length > 0
    ? channel.apiKeys
    : channel.apiKey
      ? [{ apiKey: channel.apiKey, label: "" }]
      : [];
  // 没有配置密钥也要发一次（部分自建网关无需鉴权）
  const attempts = keyEntries.length > 0 ? keyEntries : [{ apiKey: null, label: "" }];

  let lastError = null;
  for (let i = 0; i < attempts.length; i++) {
    const entry = attempts[i];
    let res;
    try {
      res = await doFetch(url, {
        method,
        headers: { ...headers, ...authHeadersFor(channel, entry.apiKey) },
        ...(bodyBuffer ? { body: bodyBuffer } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = new EndpointError(502, "custom_channel_error", err?.message || "自定义渠道不可达", {
        family: "custom",
        provider: `custom/${channel.id}`,
        channelName: channel.name || null,
        accountLabel: `密钥 ${i + 1}`,
      });
      continue;
    }

    // 中继自身拒绝（白名单 / token / 出口 IP）：直接说明，不当作密钥失效去换下一把
    if (relay && isRelayRejection(res)) {
      throw new EndpointError(
        502,
        "relay_target_rejected",
        relayRejectionHint(relay.name || relay.id || "该中继"),
        { family: "custom", provider: `custom/${channel.id}`, channelName: channel.name || null },
      );
    }

    const retryable = res.status === 401 || res.status === 403 || res.status === 429 || res.status === 402 || res.status >= 500;
    if (!retryable) {
      let body;
      try {
        body = Buffer.from(await res.arrayBuffer());
      } catch (err) {
        throw new EndpointError(502, "upstream_stream_error", err?.message || "上游响应读取失败", {
          family: "custom",
          provider: `custom/${channel.id}`,
          channelName: channel.name || null,
        });
      }
      if (attempts.length > 1 && i > 0) {
        logInfo("gateway", `自定义渠道 ${channel.name} 第 ${i + 1}/${attempts.length} 把密钥可用`);
      }
      return { status: res.status, headers: res.headers, body, relay, keyIndex: i, keyCount: attempts.length };
    }

    const why = res.status === 401 || res.status === 403
      ? "鉴权失败"
      : res.status === 429 ? "限流" : res.status === 402 ? "额度不足" : "上游不可用";
    lastError = new EndpointError(
      res.status === 401 || res.status === 403 ? 502 : res.status,
      res.status === 401 || res.status === 403 ? "custom_channel_auth" : "custom_channel_error",
      `自定义渠道${why}（密钥 ${i + 1}/${attempts.length}）`,
      {
        family: "custom",
        provider: `custom/${channel.id}`,
        channelName: channel.name || null,
        accountLabel: `密钥 ${i + 1}`,
        relayId: relay?.id || null,
      },
    );
    try { await res.body?.cancel(); } catch { /* ignore */ }
    if (attempts.length > 1) {
      logInfo("gateway", `自定义渠道 ${channel.name} 密钥 ${i + 1}/${attempts.length} ${why}，换下一把`);
    }
  }
  throw lastError || new EndpointError(502, "custom_channel_error", "自定义渠道不可达");
}
