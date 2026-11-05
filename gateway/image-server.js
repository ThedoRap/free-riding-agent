import { authenticate, errorBody, sendJson, maxBodyBytes } from "./inbound-server.js";
import { appendRequest } from "./request-log.js";
import { logError, logWarn } from "./logbuf.js";
import { isClientDisconnect, closeWithoutResponse } from "../server/client-disconnect.js";
import { resolveEndpointChannel } from "../store/custom-channels-store.js";
import { buildEndpointUrl, forwardCustomEndpoint, EndpointError } from "./endpoint-forward.js";

/**
 * 生图入站端点（2026-11-05）：
 *   POST /v1/images/generations  —— JSON 原样转发
 *   POST /v1/images/edits        —— multipart/form-data 原始字节转发（含 boundary）
 *
 * 只做协议处理：鉴权、限流、按 model/channel 选生图渠道、透传上游响应。
 * 上游路径由渠道 kind=image 的 endpoint 覆盖，缺省 /images/generations、/images/edits。
 */

const CODE_UNCONFIGURED = "image_channel_unconfigured";
const MSG_UNCONFIGURED = "未配置生图渠道（请添加 kind=image 的自定义渠道）";
const CODE_BAD_REQUEST = "bad_request";
const CODE_PAYLOAD = "payload_too_large";
const CODE_MODEL_DENIED = "model_not_allowed";
const MSG_MODEL_DENIED = "该 API Key 无权使用此模型";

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

/** 复制上游响应：content-type 原样，禁止缓存；不复制 content-length（fetch 已解压）。 */
function relayResponse(res, upstream) {
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(upstream.body);
}

async function handleImage(req, res, deps, { path, multipart }) {
  const startedAt = Date.now();
  const auth = await authenticate(req, deps);
  if (auth.error) {
    logError("inbound", `生图请求拒绝 ${auth.error} ${auth.code}: ${auth.message}`);
    return sendJson(res, auth.error, errorBody(auth.code, auth.message));
  }
  if (!deps.rateLimit(String(req.socket?.remoteAddress || "unknown"))) {
    res.setHeader("Retry-After", "60");
    return sendJson(res, 429, errorBody("rate_limited", "请求过于频繁"));
  }

  const baseLog = {
    protocol: "openai",
    endpoint: path,
    clientIp: String(req.socket?.remoteAddress || ""),
    userAgent: String(req.headers["user-agent"] || ""),
    requestedModel: String(req.headers["x-requested-model"] || "") || null,
    apiKeyId: auth.record?.id || null,
    apiKeyName: auth.record?.name || null,
  };

  let bodyBuffer;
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

  // 生图请求必须是 JSON；edits 是 multipart，原样转发不解析
  let parsed = null;
  if (!multipart) {
    try {
      parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
      return sendJson(res, 400, errorBody(CODE_BAD_REQUEST, "请求体不是合法 JSON"));
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return sendJson(res, 400, errorBody(CODE_BAD_REQUEST, "请求体必须是 JSON 对象"));
    }
  }

  const requestedModel = String(parsed?.model || req.headers["x-requested-model"] || "").trim();
  const channelParam = String(req.headers["x-channel-id"] || "").trim();

  const resolved = await resolveEndpointChannel("image", { model: requestedModel, channelId: channelParam });
  if (!resolved) {
    logError("inbound", `生图请求拒绝 503 ${CODE_UNCONFIGURED}`);
    return sendJson(res, 503, errorBody(CODE_UNCONFIGURED, MSG_UNCONFIGURED));
  }
  const { channel, modelId } = resolved;

  // 权限检查放在选渠道之后：请求不带 model 时用渠道 fullId 判定，
  // 否则「只允许某几个模型」的 Key 可以靠省略 model 绕过限制。
  const permissionModel = requestedModel || resolved.fullId;
  if (deps.modelAllowed && !deps.modelAllowed(auth.record, permissionModel)) {
    const keyLabel = auth.record?.name || auth.record?.id || "(未命名)";
    logError("inbound", `生图请求拒绝 403 ${CODE_MODEL_DENIED}: key=${keyLabel} 模型=${permissionModel}`);
    return sendJson(res, 403, errorBody(CODE_MODEL_DENIED, MSG_MODEL_DENIED));
  }

  // JSON 生图：把 model 换成裸 id（客户端可能传 custom/<渠道>/<模型>）
  let outboundBody = bodyBuffer;
  if (parsed && modelId && parsed.model !== modelId) {
    outboundBody = Buffer.from(JSON.stringify({ ...parsed, model: modelId }), "utf8");
  }

  const url = buildEndpointUrl(channel, { kind: "image", path });
  const headers = { accept: "application/json" };
  if (multipart) {
    // multipart 必须原样带上 boundary 的 content-type
    const ct = String(req.headers["content-type"] || "");
    if (ct) headers["content-type"] = ct;
  } else {
    headers["content-type"] = "application/json";
  }

  let upstream;
  try {
    upstream = await forwardCustomEndpoint({
      channel,
      url,
      method: "POST",
      headers,
      bodyBuffer: outboundBody,
      // 生图常见 30~120 秒，给足余量
      timeoutMs: 300_000,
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
    const message = e?.message || "生图上游不可达";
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
    logError("inbound", `生图请求失败 ${status} ${code}: ${message}`);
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
    logError("inbound", `生图上游返回 ${upstream.status}（渠道 ${channel.name}）`);
  }
  return relayResponse(res, upstream);
}

export async function handleImagesGenerations(req, res, deps) {
  return handleImage(req, res, deps, { path: "/images/generations", multipart: false });
}

export async function handleImagesEdits(req, res, deps) {
  return handleImage(req, res, deps, { path: "/images/edits", multipart: true });
}
