import { authenticate, errorBody, sendJson, maxBodyBytes } from "./inbound-server.js";
import { appendRequest } from "./request-log.js";
import { logError } from "./logbuf.js";
import { isClientDisconnect, closeWithoutResponse } from "../server/client-disconnect.js";
import { resolveEndpointChannel } from "../store/custom-channels-store.js";
import { buildEndpointUrl, forwardCustomEndpoint, EndpointError } from "./endpoint-forward.js";

/**
 * 搜索入站端点（2026-11-05）：POST /v1/search、GET /v1/search
 *
 * 搜索 API 各家请求/响应形状不同（Tavily 是 POST {query}、Brave 是 GET ?q=…、
 * Exa 是 POST {query}），网关不做形状转换 —— 请求原样透传、响应原样返回，
 * 由渠道的 baseUrl / endpoint / authHeader 适配具体厂商。
 *
 * 路由参数（只用于选渠道，不会转发给上游）：
 *   ?channel=ch-xxx   指定搜索渠道
 *   ?model=...        按模型 id 命中渠道的 models 列表
 * 都没有时取第一个启用的 kind=search 渠道。
 */

const CODE_UNCONFIGURED = "search_channel_unconfigured";
const MSG_UNCONFIGURED = "未配置搜索渠道（请添加 kind=search 的自定义渠道）";
const CODE_BAD_REQUEST = "bad_request";
const CODE_PAYLOAD = "payload_too_large";

function readRawBody(req) {
  const chunks = [];
  let size = 0;
  return (async () => {
    for await (const chunk of req) {
      size += chunk.length;
      if (maxBodyBytes() > 0 && size > maxBodyBytes()) {
        const err = new Error("payload_too_large");
        err.code = CODE_PAYLOAD;
        throw err;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  })();
}

function relayResponse(res, upstream) {
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(upstream.body);
}

/** 转发给上游的查询串：去掉网关自用的 channel/model 两个路由参数。 */
function upstreamQuery(searchParams) {
  if (!searchParams) return "";
  const forwarded = new URLSearchParams();
  for (const [key, value] of searchParams.entries()) {
    if (key === "channel" || key === "model") continue;
    forwarded.append(key, value);
  }
  const qs = forwarded.toString();
  return qs ? `?${qs}` : "";
}

export async function handleSearch(req, res, deps, searchParams) {
  const startedAt = Date.now();
  const auth = await authenticate(req, deps);
  if (auth.error) {
    logError("inbound", `搜索请求拒绝 ${auth.error} ${auth.code}: ${auth.message}`);
    return sendJson(res, auth.error, errorBody(auth.code, auth.message));
  }
  if (!deps.rateLimit(String(req.socket?.remoteAddress || "unknown"))) {
    res.setHeader("Retry-After", "60");
    return sendJson(res, 429, errorBody("rate_limited", "请求过于频繁"));
  }

  const isGet = req.method === "GET";
  const baseLog = {
    protocol: "openai",
    endpoint: "/v1/search",
    clientIp: String(req.socket?.remoteAddress || ""),
    userAgent: String(req.headers["user-agent"] || ""),
    apiKeyId: auth.record?.id || null,
    apiKeyName: auth.record?.name || null,
  };

  let bodyBuffer = null;
  let parsed = null;
  if (!isGet) {
    try {
      bodyBuffer = await readRawBody(req);
    } catch (err) {
      if (isClientDisconnect(err, req, res)) {
        await appendRequest({ ...baseLog, status: 499, latencyMs: Date.now() - startedAt, error: "client_aborted" });
        closeWithoutResponse(res);
        return;
      }
      if (err?.code === CODE_PAYLOAD) {
        await appendRequest({ ...baseLog, status: 413, latencyMs: 0, error: "请求体超过大小限制" });
        return sendJson(res, 413, errorBody(CODE_PAYLOAD, "请求体超过大小限制"));
      }
      throw err;
    }
    if (bodyBuffer.length > 0) {
      try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
      } catch {
        return sendJson(res, 400, errorBody(CODE_BAD_REQUEST, "请求体不是合法 JSON"));
      }
    }
  }

  const queryModel = String(searchParams?.get("model") || "").trim();
  const queryChannel = String(searchParams?.get("channel") || "").trim();
  const bodyChannel = typeof parsed?.channel === "string" ? parsed.channel.trim() : "";
  const bodyModel = typeof parsed?.model === "string" ? parsed.model.trim() : "";
  const requestedModel = queryModel || bodyModel || "";

  const resolved = await resolveEndpointChannel("search", {
    model: requestedModel,
    channelId: queryChannel || bodyChannel,
  });
  if (!resolved) {
    logError("inbound", `搜索请求拒绝 503 ${CODE_UNCONFIGURED}`);
    return sendJson(res, 503, errorBody(CODE_UNCONFIGURED, MSG_UNCONFIGURED));
  }
  const { channel, modelId } = resolved;

  // 与生图同口径：不带 model 时按渠道 fullId 判权限，避免省略 model 绕过 Key 限制
  const permissionModel = requestedModel || resolved.fullId;
  if (deps.modelAllowed && !deps.modelAllowed(auth.record, permissionModel)) {
    const keyLabel = auth.record?.name || auth.record?.id || "(未命名)";
    logError("inbound", `搜索请求拒绝 403 model_not_allowed: key=${keyLabel} 模型=${permissionModel}`);
    return sendJson(res, 403, errorBody("model_not_allowed", "该 API Key 无权使用此模型"));
  }

  const url = buildEndpointUrl(channel, { kind: "search", search: upstreamQuery(searchParams) });
  const headers = { accept: "application/json" };
  // 路由字段不转发：channel 是网关自用的；model 若是 custom/<渠道>/<模型> 形态
  // 上游不认识（裸模型名则保留，部分搜索 API 自己也接受 model）。
  let outboundBody = bodyBuffer;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const copy = { ...parsed };
    let changed = false;
    if (Object.hasOwn(copy, "channel")) {
      delete copy.channel;
      changed = true;
    }
    const rawModel = typeof copy.model === "string" ? copy.model.trim() : "";
    if (rawModel && (rawModel.startsWith("custom/") || rawModel.startsWith(`${channel.id}/`) || rawModel === channel.id)) {
      delete copy.model;
      changed = true;
    }
    if (changed) outboundBody = Buffer.from(JSON.stringify(copy), "utf8");
  }
  if (!isGet && outboundBody && outboundBody.length > 0) {
    headers["content-type"] = String(req.headers["content-type"] || "application/json");
  }

  let upstream;
  try {
    upstream = await forwardCustomEndpoint({
      channel,
      url,
      method: isGet ? "GET" : "POST",
      headers,
      bodyBuffer: !isGet && outboundBody && outboundBody.length > 0 ? outboundBody : null,
      timeoutMs: 120_000,
      globalRelay: deps.relay,
    });
  } catch (err) {
    if (isClientDisconnect(err, req, res)) {
      await appendRequest({ ...baseLog, status: 499, latencyMs: Date.now() - startedAt, error: "client_aborted" });
      closeWithoutResponse(res);
      return;
    }
    const e = err instanceof EndpointError ? err : null;
    const status = e?.status || 502;
    const code = e?.code || "custom_channel_error";
    const message = e?.message || "搜索上游不可达";
    const diag = e?.diagnostic || {};
    await appendRequest({
      ...baseLog,
      family: diag.family || "custom",
      provider: diag.provider || `custom/${channel.id}`,
      channelName: channel.name || null,
      model: modelId || requestedModel || null,
      accountLabel: diag.accountLabel || null,
      relayId: diag.relayId || null,
      status,
      latencyMs: Date.now() - startedAt,
      error: message,
    });
    logError("inbound", `搜索请求失败 ${status} ${code}: ${message}`);
    return sendJson(res, status, errorBody(code, message));
  }

  await appendRequest({
    ...baseLog,
    family: "custom",
    provider: `custom/${channel.id}`,
    channelName: channel.name || null,
    model: modelId || requestedModel || null,
    relayId: upstream.relay?.id || null,
    status: upstream.status,
    latencyMs: Date.now() - startedAt,
    error: upstream.status >= 400 ? `上游返回 ${upstream.status}` : null,
  });
  if (upstream.status >= 400) {
    logError("inbound", `搜索上游返回 ${upstream.status}（渠道 ${channel.name}）`);
  }
  return relayResponse(res, upstream);
}
