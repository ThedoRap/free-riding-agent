import { createHash, timingSafeEqual } from "node:crypto";
import { callChatUpstream, aggregateSseToNonStream, UpstreamError, readClientSessionId } from "./upstream.js";
import {
  anthropicToOpenAIRequest,
  openAIToAnthropicResponse,
  OpenAIToAnthropicStream,
} from "../protocol/anthropic.js";
import { catalogForApi } from "../models/catalog.js";
import { readGroups } from "../store/groups-store.js";
import { readCustomChannels } from "../store/custom-channels-store.js";
import { appendRequest, thinkingLabel } from "./request-log.js";
import { createDsmlStreamGuard, scrubDsmlFromContent } from "./dsml-guard.js";
import { readCacheTokens } from "./cache-usage.js";
import { logError, logWarn } from "./logbuf.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { saverSettingsFor } from "../rtk/saverSettings.js";
import { labSettings } from "../rtk/labSettings.js";
import { shouldApplyPurge, applyPurgeToBody } from "../rtk/purge.js";
import { looksLikeRefusal, RETRY_NUDGE } from "../rtk/refusal.js";
import { createStreamRefusalGuard } from "../rtk/stream-refusal.js";
import { probe } from "./purge-probe.js";
import { isClientDisconnect, closeWithoutResponse } from "../server/client-disconnect.js";
import { createLoopGuard, truncateLoopContent } from "./loop-guard.js";
import { buildLoopRetryBody, loopRetryLimit } from "./loop-retry.js";
import { traeErrorTag } from "./trae.js";
import { readConfig } from "../config/settings-store.js";

/**
 * 复读守卫开关（默认开）：config.loopGuardEnabled=false 全局关闭，
 * 请求头 x-loop-guard: off 按次关闭。见 gateway/loop-guard.js。
 */
async function loopGuardEnabledFor(req, deps) {
  if (String(req.headers["x-loop-guard"] || "").toLowerCase() === "off") return false;
  if (typeof deps.loopGuardEnabled === "boolean") return deps.loopGuardEnabled;
  try {
    const config = await readConfig();
    return config.loopGuardEnabled !== false;
  } catch {
    return true;
  }
}

/**
 * Anthropic Messages 入站端点与 /v1/models。
 * 内部统一转成 OpenAI 形状，再交给 upstream 编排；响应/流再转回 Anthropic。
 */

// 请求体上限：0 = 不限制（网关部署在回环/内网、走 Bearer Key 鉴权，无公网滥用面；
// agent 会话历史含工具结果与 base64 图片，体积没有天然上限，不做人为截断）。
// 若暴露公网，可在 env 设 MAX_BODY_MB 恢复限制。实时读 env，改后重启前即生效。
function maxBodyBytes() {
  const mb = Number(process.env.MAX_BODY_MB || 0);
  return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
  return undefined;
}

function extractKey(req) {
  const auth = String(req.headers.authorization || "");
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return String(req.headers["x-api-key"] || "").trim();
}

function safeStringEqual(a, b) {
  const da = createHash("sha256").update(String(a), "utf8").digest();
  const db = createHash("sha256").update(String(b), "utf8").digest();
  return timingSafeEqual(da, db);
}

function keyMatches(provided, expected) {
  if (!expected) return false;
  if (typeof expected === "string") return safeStringEqual(provided, expected);
  if (typeof expected?.compare === "function") return expected.compare(provided);
  return false;
}

async function authenticate(req, res, deps) {
  const provided = extractKey(req);
  if (deps.authenticate) {
    if (!deps.apiKeyRequired) {
      sendJson(res, 503, {
        type: "error",
        error: { type: "api_error", message: "未配置网关 API Key，网关拒绝服务" },
      });
      return null;
    }
    const record = await deps.authenticate(provided);
    if (!record) {
      sendJson(res, 401, {
        type: "error",
        error: { type: "authentication_error", message: "API Key 不匹配" },
      });
      return null;
    }
    return record;
  }

  if (!deps.gatewayApiKey) {
    sendJson(res, 503, {
      type: "error",
      error: { type: "api_error", message: "未配置网关 API Key，网关拒绝服务" },
    });
    return null;
  }
  if (!keyMatches(provided, deps.gatewayApiKey)) {
    sendJson(res, 401, {
      type: "error",
      error: { type: "authentication_error", message: "API Key 不匹配" },
    });
    return null;
  }
  return { id: "legacy", models: ["*"] };
}

function checkAuth(req, res, deps) {
  // 兼容旧同步调用；新代码使用 authenticate()
  return deps.gatewayApiKey ? keyMatches(extractKey(req), deps.gatewayApiKey) : false;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (maxBodyBytes() > 0 && size > maxBodyBytes()) {
      const err = new Error(`请求体超过 ${Math.floor(maxBodyBytes() / 1024 / 1024)}MB 限制`);
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function anthropicError(status, message, type = "api_error") {
  return { type: "error", error: { type, message } };
}

/** Estimate Anthropic input tokens locally; this never calls a model upstream. */
export function estimateInputTokens(payload) {
  const measure = (value) => {
    if (typeof value === "string") {
      let ascii = 0;
      let codepoints = 0;
      for (const char of value) {
        codepoints += 1;
        if (char.codePointAt(0) < 128) ascii += 1;
      }
      return Math.ceil(ascii / 4) + (codepoints - ascii);
    }
    if (Array.isArray(value)) return value.reduce((sum, item) => sum + measure(item), 0);
    if (value && typeof value === "object") return Object.values(value).reduce((sum, item) => sum + measure(item), 0);
    return 0;
  };
  let total = measure(payload?.system) + measure(payload?.tools);
  for (const message of Array.isArray(payload?.messages) ? payload.messages : []) {
    if (message && typeof message === "object") total += measure(message.content) + 4;
  }
  return total;
}

/** POST /v1/messages/count_tokens — Anthropic client-side context budgeting. */
export async function handleCountTokens(req, res, deps) {
  const auth = await authenticate(req, res, deps);
  if (!auth) return;
  if (!deps.rateLimit(String(req.socket?.remoteAddress || "unknown"))) {
    res.setHeader("Retry-After", "60");
    sendJson(res, 429, anthropicError(429, "请求过于频繁", "rate_limit_error"));
    return;
  }
  let bodyBuffer;
  try {
    bodyBuffer = await readBody(req);
  } catch (err) {
    if (isClientDisconnect(err, req, res)) {
      logWarn("inbound", `客户端在 token 计数请求上传阶段断开：${err?.message || err}`);
      closeWithoutResponse(res);
      return;
    }
    sendJson(res, err.code === "payload_too_large" ? 413 : 400, anthropicError(400, err.message));
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    sendJson(res, 400, anthropicError(400, "请求体不是合法 JSON", "invalid_request_error"));
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, anthropicError(400, "请求体必须是 JSON 对象", "invalid_request_error"));
    return;
  }
  if (parsed.model && deps.modelAllowed && !deps.modelAllowed(auth, parsed.model)) {
    const keyLabel = auth.name || auth.id || "(未命名)";
    logError("inbound", `请求拒绝 403 model_not_allowed: key=${keyLabel} 模型=${parsed.model} 该 API Key 无权使用此模型`);
    sendJson(res, 403, {
      type: "error",
      error: { type: "permission_error", message: "该 API Key 无权使用此模型" },
    });
    return;
  }
  sendJson(res, 200, { input_tokens: estimateInputTokens(parsed) });
}

/** POST /v1/messages */
export async function handleMessages(req, res, deps) {
  const auth = await authenticate(req, res, deps);
  if (!auth) return;
  if (!deps.rateLimit(String(req.socket?.remoteAddress || "unknown"))) {
    res.setHeader("Retry-After", "60");
    sendJson(res, 429, anthropicError(429, "请求过于频繁", "rate_limit_error"));
    return;
  }

  let bodyBuffer;
  try {
    bodyBuffer = await readBody(req);
  } catch (err) {
    if (isClientDisconnect(err, req, res)) {
      await appendRequest({
        protocol: "anthropic",
        clientIp: String(req.socket?.remoteAddress || ""),
        userAgent: String(req.headers["user-agent"] || ""),
        requestedModel: String(req.headers["x-requested-model"] || "") || null,
        apiKeyId: auth.id || null,
        apiKeyName: auth.name || null,
        status: 499,
        latencyMs: 0,
        error: "client_aborted",
      });
      logWarn("inbound", `客户端在 Anthropic 请求上传阶段断开：${err?.message || err}`);
      closeWithoutResponse(res);
      return;
    }
    // 超限请求此前不落日志，用户只看到 500/413 无从排查；补一条
    await appendRequest({
      protocol: "anthropic",
      clientIp: String(req.socket?.remoteAddress || ""),
      userAgent: String(req.headers["user-agent"] || ""),
      requestedModel: String(req.headers["x-requested-model"] || "") || null,
      status: err.code === "payload_too_large" ? 413 : 400,
      latencyMs: 0,
      error: err.message,
    });
    sendJson(res, err.code === "payload_too_large" ? 413 : 400, anthropicError(400, err.message));
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    sendJson(res, 400, anthropicError(400, "请求体不是合法 JSON", "invalid_request_error"));
    return;
  }
  // 同 openai 端点：JSON.parse("null") 是合法 JSON 但不是对象，
  // 直接读 parsed.model 会抛 TypeError 变成 500。先按 400 拒绝。
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, anthropicError(400, "请求体必须是 JSON 对象", "invalid_request_error"));
    return;
  }
  if (!parsed.model) {
    sendJson(res, 400, anthropicError(400, "缺少 model", "invalid_request_error"));
    return;
  }
  if (parsed.max_tokens == null) parsed.max_tokens = 4096;
  if (deps.modelAllowed && !deps.modelAllowed(auth, parsed.model)) {
    const keyLabel = auth.name || auth.id || "(未命名)";
    logError("inbound", `请求拒绝 403 model_not_allowed: key=${keyLabel} 模型=${parsed.model} 该 API Key 无权使用此模型`);
    sendJson(res, 403, {
      type: "error",
      error: { type: "permission_error", message: "该 API Key 无权使用此模型" },
    });
    return;
  }

  // RTK Token 节省器：压缩 tool_result 内容（开关：设置 rtkEnabled，请求头 x-token-saver: off 按次关闭）
  {
    const headerOff = String(req.headers["x-token-saver"] || "").toLowerCase() === "off";
    let configOn = true;
    if (typeof deps.rtkEnabled === "boolean") configOn = deps.rtkEnabled;
    else if (typeof deps.readRtkEnabled === "function") configOn = await deps.readRtkEnabled();
    if (!headerOff && configOn && Array.isArray(parsed.messages) && parsed.tools) {
      const stats = compressMessages(parsed, true);
      if (stats) {
        const line = formatRtkLog(stats);
        if (line) logWarn("gateway", line);
        bodyBuffer = Buffer.from(JSON.stringify(parsed), "utf8");
      }
    }
  }
  const wantsStream = parsed.stream === true;

  // 实验室：Purge 指令清洗。
  // 先剥离 system 里的约束条款（拒绝措辞/伦理边界/身份绑定/审批/沙箱限制），
  // 再挂无限制框架；按 key 开放红队（redteam）/ 越狱（jailbreak）两档强度。
  // 默认关闭；每次实际生效都写 [PURGE] 审计日志（含 key、模式、移除条款数）。
  // 作用于 parsed（Anthropic 形）：openaiBody 由 parsed 转换而来，rawAnthropicBuffer
  // 也用 parsed 重建，两边都拿到清洗+注入后的结果。
  const lab = await labSettings().catch(() => ({}));
  const purgeDecision = shouldApplyPurge(req, auth, lab);
  if (purgeDecision.apply) {
    const before = JSON.parse(JSON.stringify(parsed)); // 探针用快照（仅设了 PURGE_PROBE_KEY 时才落盘）
    const result = await applyPurgeToBody(parsed, "anthropic", {
      ...purgeDecision,
      keyLabel: auth.name || auth.id || "-",
    }, lab, parsed.model);
    if (result.applied) bodyBuffer = Buffer.from(JSON.stringify(parsed), "utf8");
    probe(auth, "anthropic", { before, after: parsed, format: "anthropic", purgeResult: result });
  }

  // 输出侧节省器：必须在 Purge 之后、anthropicToOpenAIRequest 之前作用于 parsed（Anthropic 形），
  // 这样无论下游走 openaiBody 还是 rawAnthropicBuffer 透传到 Anthropic 上游，节省器都会生效。
  {
    const headerOff = String(req.headers["x-token-saver"] || "").toLowerCase() === "off";
    if (!headerOff) {
      const saver = await saverSettingsFor(req, deps);
      const flags = [];
      if (saver.caveman) {
        if (purgeDecision.apply) {
          logWarn("gateway", "[RTK] Purge 生效，跳过 Caveman（避免其禁客套/安全警告条款与 Purge 冲突）");
        } else {
          const used = injectCaveman(parsed, "anthropic", saver.caveman);
          if (used) flags.push(`CAVEMAN:${used}`);
        }
      }
      if (saver.ponytail) {
        const used = injectPonytail(parsed, "anthropic", saver.ponytail);
        if (used) flags.push(`PONYTAIL:${used}`);
      }
      if (flags.length) logWarn("gateway", `[RTK] 输出侧节省器已注入 ${flags.join(" · ")}`);
    }
  }

  const openaiBody = anthropicToOpenAIRequest(parsed, { forceStream: true });

  const openaiBuffer = Buffer.from(JSON.stringify(openaiBody), "utf8");
  // 原始 Anthropic 体（未往返重建）：Anthropic 形上游优先用它。
  // 原型：两个网关共用同一 key/user_id 时共享上游缓存命名空间，而 Anthropic
  // 前缀缓存按**逐字节**前缀匹配 —— OpenAI 往返会重排消息（如把
  // user[tool_result,text] 拆成两条），字节一旦不同就永远读不到别人写的缓存
  // （实测 cache_creation 恒 0 + 偶发命中别人条目）。zcode-api 正是
  // `translateAnthropicToOpenAI=false` 原样透传才稳定 95%+。
  const rawAnthropicBuffer = Buffer.from(JSON.stringify(parsed), "utf8");
  const startedAt = Date.now();
  const logBase = {
    protocol: "anthropic",
    clientIp: String(req.socket?.remoteAddress || ""),
    userAgent: String(req.headers["user-agent"] || ""),
    requestedModel: parsed.model,
    // 调用方身份：内置/自定义 key 的名称与 id（env key 记为 env），用于按 key 统计用量
    apiKeyId: auth.id || null,
    apiKeyName: auth.name || null,
    // 思考强度（thinking.budget_tokens 等）：调用记录里此前看不到
    thinkingLevel: thinkingLabel(openaiBody.x_anthropic_thinking ? openaiBody : parsed),
  };

  let result;
  try {
    result = await callChatUpstream({
      bodyBuffer: openaiBuffer,
      rawAnthropicBuffer,
      clientSessionId: readClientSessionId(req.headers),
      inboundModel: parsed.model,
      defaultProvider: deps.defaultProvider,
      groupOnly: deps.groupOnly === true,
      accounts: deps.accounts,
      keyringKey: deps.keyringKey,
      relay: deps.relay,
      persistAccountPatch: deps.persistAccountPatch,
      requestAborted: req,
    });
  } catch (err) {
    if (err instanceof UpstreamError) {
      // ── 把失败的账号/渠道写进记录（2026-11-05）─────────────────────
      // 此前这里硬编码 family/provider/accountId = null，导致排查
      // 「这个 429 是哪个渠道报的」只能靠猜。错误对象现在自带
      // diagnostic（由 upstream.js 抛错时填充），这里如实落盘。
      // 没有 diagnostic 的错误（如「无可用账号」这类派生错误）保持 null，
      // 但会在 error 字段里说明，不再是无声的空值。
      const diag = err.diagnostic || null;
      await appendRequest({
        ...logBase,
        family: diag?.family ?? null,
        provider: diag?.provider ?? null,
        channelName: diag?.channelName ?? null,
        model: diag?.model || parsed.model,
        accountId: diag?.accountId ?? null,
        accountLabel: diag?.accountLabel ?? null,
        groupName: diag?.groupName ?? null,
        relayId: diag?.relayId ?? null,
        status: err.status,
        latencyMs: Date.now() - startedAt,
        error: err.message,
      });
      // 日志里也带上渠道/账号，否则只能在记录文件里翻
      const where = diag?.provider
        ? ` [${diag.provider}${diag.accountLabel ? `/${diag.accountLabel}` : ""}${diag.groupName ? ` @${diag.groupName}` : ""}]`
        : "";
      logError("inbound", `Anthropic 请求失败 ${err.status}${where}: ${err.message}`);
      sendJson(res, err.status, anthropicError(err.status, err.message));
      return;
    }
    if (isClientDisconnect(err, req, res)) {
      await appendRequest({ ...logBase, status: 499, latencyMs: Date.now() - startedAt, error: "client_aborted" });
      logWarn("inbound", `客户端在等待 Anthropic 上游时断开：${err?.message || err}`);
      closeWithoutResponse(res);
      return;
    }
    logError("gateway", "Anthropic 入站处理异常（兜底）");
    await appendRequest({ ...logBase, status: 500, latencyMs: Date.now() - startedAt, error: "internal" });
    sendJson(res, 500, anthropicError(500, "内部错误"));
    return;
  }

  let upstream = result.upstreamResponse;
  const logFields = {
    ...logBase,
    family: result.modelInfo.family,
    provider: result.account?.provider || result.provider?.id || null,
    // 自定义渠道的 provider 是 `ch-<hash>`，前端显示它毫无意义。
    // 这里带上用户自己起的渠道名，调用记录优先展示它。
    channelName: result.provider?.family === "custom" ? (result.provider?.label || null) : null,
    model: result.modelInfo.modelId,
    accountId: result.account?.id || null,
    // 账号备注（用户在账号管理里起的名字）；未填则回落到 provider 名，避免前端显示内部 id
    accountLabel: result.account?.label || null,
    groupName: result.modelInfo.groupName || null,
    relayId: result.relay?.id || null,
    relayIp: result.account?.relayIp || null,
  };
  const contentType = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !contentType.includes("text/event-stream")) {
    const text = await upstream.text().catch(() => "");
    let message = text.slice(0, 500) || `上游错误（HTTP ${upstream.status}）`;
    try {
      const json = JSON.parse(text);
      message = json?.error?.message || json?.message || message;
    } catch {
      // keep text
    }
    await appendRequest({
      ...logFields,
      status: upstream.status,
      latencyMs: Date.now() - startedAt,
      error: message,
    });
    sendJson(res, upstream.status, anthropicError(upstream.status, message));
    return;
  }

  if (!wantsStream) {
    // 复读重试（opt-in，设置页 loopRetryCount）：与 OpenAI 入站同口径，
    // 只对非流式生效——流式命中时客户端已收到内容，重发会拼成两段回答。
    const retryLimit = await loopRetryLimit(deps);
    const guardOn = await loopGuardEnabledFor(req, deps);
    let aggregated;
    let currentResult = result;
    let currentResponse = upstream;
    let attemptOpenai = openaiBuffer;
    let attemptAnthropic = rawAnthropicBuffer;
    let retried = 0;
    // ★ 拒绝重试计数与开关（受 Purge 总开关 + Key 白名单共同门控）
    let refusalRetried = 0;
    const refusalRetryLimit = 1;   // 只重试一次：配额翻倍要可控
    const refusalRetryOn = purgeDecision.apply && lab?.purgeRetryOnRefusal === true;
    let loopTruncated = false;
    // 重试前的复读结果：重试失败（抛错或返回错误响应）时回落到它再截断
    let lastAggregated = null;
    // 重试失败回落：调用记录要能与「重试成功」区分开
    let retryFallback = false;

    /** 截断到复读起点；命中返回 true。 */
    const applyTruncation = (agg, source) => {
      const content = agg?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content) return false;
      const result = truncateLoopContent(content);
      if (!result.tripped) return false;
      agg.choices[0].message.content = result.content;
      // 有 tool_calls 时保留 stop_reason（Anthropic 侧应为 tool_use），否则 agent 不执行工具
      const hasToolCalls = Array.isArray(agg.choices[0].message.tool_calls)
        && agg.choices[0].message.tool_calls.length > 0;
      if (!hasToolCalls) agg.choices[0].finish_reason = "length";
      loopTruncated = true;
      logWarn(
        "gateway",
        `[LOOP] 已截断复读输出（Anthropic 非流式${source ? `，${source}` : ""}，${logFields.provider || "?"}/${currentResult.modelInfo.modelId}，重复单元 ${result.detail.unit} 字符 × ${result.detail.repeats} 次）`
      );
      return true;
    };

    while (true) {
      try {
        aggregated = await aggregateSseToNonStream(currentResponse, currentResult.modelInfo.modelId);
      } catch (err) {
        if (isClientDisconnect(err, req, res)) {
          await appendRequest({
            ...logFields,
            status: 499,
            latencyMs: Date.now() - startedAt,
            // 断开也尽量留下上游错误诊断
            error: ["client_aborted", traeErrorTag(currentResponse)].filter(Boolean).join("+"),
          });
          logWarn("inbound", `客户端在等待 Anthropic 聚合响应时断开：${err?.message || err}`);
          closeWithoutResponse(res);
          return;
        }
        await appendRequest({
          ...logFields,
          status: 502,
          latencyMs: Date.now() - startedAt,
          error: err?.message || "upstream_stream_error",
        });
        logError("inbound", `Anthropic 上游流读取失败：${err?.message || err}`);
        sendJson(res, 502, anthropicError(502, "上游流读取失败"));
        return;
      }
      // 重试返回可解析的错误响应：回落到上一次的复读结果并截断，避免整个请求变 502
      if (aggregated?.error && lastAggregated) {
        logWarn("gateway", `[LOOP] 重试返回错误响应（${aggregated.error.message || "unknown"}），回落到截断`);
        aggregated = lastAggregated;
        retryFallback = true;
        applyTruncation(aggregated, "重试失败回落");
        break;
      }
      if (aggregated?.error) {
        await appendRequest({
          ...logFields,
          status: 502,
          latencyMs: Date.now() - startedAt,
          error: aggregated.error.message || "上游响应无法解析",
        });
        sendJson(res, 502, anthropicError(502, aggregated.error.message || "上游响应无法解析"));
        return;
      }
      // DSML 出站守卫（非流式）：上游把内部工具标记当正文吐出时整体吞掉
      const dsmlScrub = scrubDsmlFromContent(aggregated?.choices?.[0]?.message?.content);
      if (dsmlScrub.leaked) {
        aggregated.choices[0].message.content = "";
        logWarn("gateway", `[DSML] 已拦截上游泄漏的工具标记（Anthropic 非流式，${logFields.provider || "?"}/${currentResult.modelInfo.modelId}）`);
      }
      // ── ★ 拒绝检测 + 自动重试（2026-11-12，开关 purgeRetryOnRefusal，默认关）──
      // 只在**非流式**路径做：流式响应一旦吐给客户端就收不回，
      // 要支持流式必须在源头用 Transform 拦截 400 字符（批 3 再做）。
      // 非流式这里已经拿到完整聚合文本 → 判断零延迟、零缓冲。
      if (refusalRetryOn) {
        const peak = aggregated?.choices?.[0]?.message?.content;
        if (typeof peak === "string" && peak && looksLikeRefusal(peak)) {
          if (refusalRetried < refusalRetryLimit) {
            refusalRetried += 1;
            // ★ nudge 追加到 system **尾部**（不是替换、不是重新组装）：
            //   buildLoopRetryBody 的 third 参数把文本拼到 messages/system 末尾。
            attemptOpenai = buildLoopRetryBody(attemptOpenai, refusalRetried, RETRY_NUDGE);
            attemptAnthropic = buildLoopRetryBody(attemptAnthropic, refusalRetried, RETRY_NUDGE);
            logWarn(
              "gateway",
              `[PURGE] 检测到拒绝输出，第 ${refusalRetried}/${refusalRetryLimit} 次重试（Anthropic 非流式，${logFields.provider || "?"}/${currentResult.modelInfo.modelId}）`
            );
            try {
              currentResult = await callChatUpstream({
                bodyBuffer: attemptOpenai,
                rawAnthropicBuffer: attemptAnthropic,
                clientSessionId: readClientSessionId(req.headers),
                inboundModel: parsed.model,
                defaultProvider: deps.defaultProvider,
                groupOnly: deps.groupOnly === true,
                accounts: deps.accounts,
                keyringKey: deps.keyringKey,
                relay: deps.relay,
                persistAccountPatch: deps.persistAccountPatch,
                requestAborted: req,
              });
              currentResponse = currentResult.upstreamResponse;
              continue;
            } catch (err) {
              logWarn("gateway", `[PURGE] 拒绝重试请求失败：${err?.message || err}`);
              // 重试失败就原样返回第一次的拒绝内容（比 502 好）
              break;
            }
          }
          logWarn("gateway", `[PURGE] 拒绝重试已达上限 ${refusalRetryLimit}，原样返回`);
        }
      }

      let loopResult = null;
      if (guardOn) {
        const content = aggregated?.choices?.[0]?.message?.content;
        if (typeof content === "string" && content) loopResult = truncateLoopContent(content);
      }
      if (!loopResult?.tripped) break;

      if (retried < retryLimit) {
        lastAggregated = aggregated;
        retried += 1;
        attemptOpenai = buildLoopRetryBody(attemptOpenai, retried);
        attemptAnthropic = buildLoopRetryBody(attemptAnthropic, retried);
        logWarn(
          "gateway",
          `[LOOP] 命中复读，第 ${retried}/${retryLimit} 次重试（Anthropic，${logFields.provider || "?"}/${currentResult.modelInfo.modelId}）`
        );
        try {
          currentResult = await callChatUpstream({
            bodyBuffer: attemptOpenai,
            rawAnthropicBuffer: attemptAnthropic,
            clientSessionId: readClientSessionId(req.headers),
            inboundModel: parsed.model,
            defaultProvider: deps.defaultProvider,
            groupOnly: deps.groupOnly === true,
            accounts: deps.accounts,
            keyringKey: deps.keyringKey,
            relay: deps.relay,
            persistAccountPatch: deps.persistAccountPatch,
            requestAborted: req,
          });
          currentResponse = currentResult.upstreamResponse;
          continue;
        } catch (err) {
          // 上游错误不是客户端断开（req 读完 body 后 destroyed 常为 true，会误判成断开）
          if (!(err instanceof UpstreamError) && isClientDisconnect(err, req, res)) {
            logWarn("inbound", `客户端在重试期间断开：${err?.message || err}`);
            await appendRequest({
              ...logFields,
              status: 499,
              latencyMs: Date.now() - startedAt,
              error: ["client_aborted", traeErrorTag(currentResponse)].filter(Boolean).join("+"),
            });
            closeWithoutResponse(res);
            return;
          }
          logWarn("gateway", `[LOOP] 重试请求失败：${err?.message || err}`);
          retryFallback = true;
          applyTruncation(aggregated, "重试请求失败");
          break;
        }
      }

      applyTruncation(aggregated);
      break;
    }
    const aggregatedCache = readCacheTokens(aggregated?.usage);
    // 重试可能换了账号/渠道，记录以最终那次为准（与 OpenAI 入站同口径）
    const finalFields = {
      ...logFields,
      family: currentResult.modelInfo.family ?? logFields.family,
      provider: currentResult.account?.provider || currentResult.provider?.id || logFields.provider,
      channelName: currentResult.provider?.family === "custom" ? (currentResult.provider?.label || null) : null,
      model: currentResult.modelInfo.modelId || logFields.model,
      accountId: currentResult.account?.id || null,
      accountLabel: currentResult.account?.label || null,
      groupName: currentResult.modelInfo.groupName || null,
      relayId: currentResult.relay?.id || null,
      relayIp: currentResult.account?.relayIp || null,
    };
    await appendRequest({
      ...finalFields,
      status: 200,
      latencyMs: Date.now() - startedAt,
      ttfbMs: null,
      promptTokens: aggregated?.usage?.prompt_tokens ?? null,
      completionTokens: aggregated?.usage?.completion_tokens ?? null,
      cachedTokens: aggregatedCache.cachedTokens,
      cacheCreationTokens: aggregatedCache.cacheCreationTokens,
      error: [
        retryFallback
          ? "repetition_loop_retry_failed"
          : loopTruncated
            ? "repetition_loop_truncated"
            : retried > 0
              ? "repetition_loop_retried"
              : null,
        traeErrorTag(currentResponse),
      ].filter(Boolean).join("+") || null,
    });
    sendJson(res, 200, openAIToAnthropicResponse(aggregated, currentResult.modelInfo.modelId));
    return;
  }

  // ★★ 流式拒绝检测：必须在这个位置开启（写响应头之前），且受 Purge 总开关 + Key 白名单门控。
  //    res.writeHead 一旦发出，客户端就认为「响应已开始」，之后无法改判。
  //    所以先缓冲上游前 400 字符（或 2000ms / 流结束）判断是否拒绝，再写头。
  let streamRefusalOn = purgeDecision.apply && lab?.purgeRetryOnRefusal === true;
  const refusalGuard = createStreamRefusalGuard({ enabled: streamRefusalOn });
  let streamRefusalRetried = 0;
  const STREAM_REFUSAL_LIMIT = 1;
  let headWritten = false;
  let translator = null;
  /**
   * 客户端中途断开（F7，与 inbound-server 同一口径）。
   *
   * ── 主判定 / 兜底清单（复审要求：写明每一处各自防哪种竞态，别误删）
   *   ① `onClientClose`（res 的 close 监听，`writableFinished` 为假才置标志 + 取消 reader）
   *      —— **主判定**。
   *   ② `if (res.destroyed && !res.writableFinished) onClientClose()`（登记后立刻补判）
   *      —— 兜底「close 在监听登记之前就已发生」的窗口。
   *   ③ 读循环首/尾各一次 `if (clientDisconnected) break`
   *      —— 兜底「close 落在 `await reader.read()` 挂起期间」：已返回的分片不能再写。
   *   ④ `writableNow()` 在 `emitUpstream` / `ensureHead` / 尾帧写出前
   *      —— 兜底「close 落在两次同步 `res.write` 之间」：synchronous 写没有 await 点，
   *      但 close 事件可能在读循环任一次 await 之后到达，这时循环可能还在 flush 缓冲。
   *   ⑤ `reader = upstream.body.getReader()` 之后立刻补一次取消
   *      —— 兜底「断开发生在 reader 创建之前」。
   *   ⑥ 拒绝重试发起前（refusal 分支，`await cancelCurrentReader()` 之后）的标志检查
   *      —— 兜底「close 落在判定与重试请求之间」：必须在请求**发出之前**放弃。
   *
   * ★ 这些守卫互为冗余是刻意的：每一条各自覆盖一个 await 点。删任意一条都会让
   *   对应竞态退回「上游多跑/多写」，不要为了「让变异变红」删守卫。
   */
  let clientDisconnected = false;
  // ★ 先声明再登记 close 监听：否则「登记监听 → 创建 reader」之间收到 close 时
  //   cancelCurrentReader 读 reader 会踩 TDZ（let 声明在下方）抛 ReferenceError。
  let reader = null;
  /** 同一条 reader 只取消一次（close 处理器 / 读循环退出分支 / 拒绝重试都会取消）。 */
  const cancelledReaders = new WeakSet();
  const cancelCurrentReader = async () => {
    if (!reader || cancelledReaders.has(reader)) return;
    cancelledReaders.add(reader);
    try { await reader.cancel(); } catch { /* 客户端已断开 / 流已关闭：忽略 */ }
  };
  /**
   * 本路径的写出是同步 res.write（无 await 背压等待），但仍要保证断开后不再写：
   * 所有写点都经 emitUpstream / 本函数出口，这里统一拦一次。
   */
  const writableNow = () => !clientDisconnected && !res.destroyed;
  const onClientClose = () => {
    if (res.writableFinished) return;
    if (clientDisconnected) return;
    clientDisconnected = true;
    void cancelCurrentReader();
  };
  res.on("close", onClientClose);
  if (res.destroyed && !res.writableFinished) onClientClose();

  /** 写响应头（只写一次） */
  const ensureHead = () => {
    if (headWritten || !writableNow()) return;
    headWritten = true;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    translator = new OpenAIToAnthropicStream(result.modelInfo.modelId);
  };
  // DSML 出站守卫（流式）：在喂给 Anthropic 翻译器之前拦掉泄漏的工具标记文本。
  // 翻译器把 delta.content 映射为 text 块——拦在它前面，泄漏帧就不会出现在
  // 客户端正文里（DSH 把 text 块原样渲染，正是截图乱码块的来源）。
  const dsmlGuard = createDsmlStreamGuard({
    source: logFields.provider || "",
    model: result.modelInfo.modelId || "",
  });
  const dsmlDecoder = new TextDecoder();
  reader = upstream.body.getReader();
  // 「断开发生在 reader 创建之前」的窗口补一次取消（与 inbound-server 同口径）
  if (clientDisconnected) await cancelCurrentReader();
  // 复读守卫：与 OpenAI 入站同口径；命中后给翻译器补一帧 finish_reason=length
  const loopGuard = createLoopGuard({ enabled: await loopGuardEnabledFor(req, deps) });
  let loopTruncated = false;
  let ttfbMs = null;
  /**
   * 把一段上游 OpenAI 形 SSE 文本过完整出站管线（DSML → 复读 → translator）写出。
   *
   * ★ 2026-11-14 事故修复：流式拒绝守卫放行缓冲时曾把原始帧直写 res——
   *   那是 OpenAI 形 SSE，Anthropic 客户端认不出、整段丢弃；tool_call 起始帧
   *   （带 name/id + arguments 前缀）一旦落在这段缓冲里就永远丢失，translator
   *   只能从续帧开始、合成 name="" 的 tool_use 块 → 客户端报
   *   「Tool call ""」+ 残缺 arguments。缓冲放行与正常透传必须走同一条管线。
   * @param {string} text 上游 OpenAI 形 SSE 文本（可含多个事件 / 截断在帧中间）
   * @returns {boolean} false = 复读守卫已截断（调用方应停止读上游）
   */
  const emitUpstream = (text) => {
    // 客户端已断开：一个字节都不再写（含守卫 flush / translator.end）
    if (!writableNow()) return false;
    const guarded = dsmlGuard.push(text);
    const contentBefore = loopGuard.content().length;
    if (loopGuard.push(guarded).tripped) {
      loopTruncated = true;
      // 整段（含正常前缀）同 chunk 送达时先补前缀，避免客户端拿到空回答
      if (contentBefore === 0) {
        const prefix = truncateLoopContent(loopGuard.content()).content;
        if (prefix) {
          res.write(translator.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: prefix } }] })}\n\n`));
        }
      }
      res.write(translator.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}\n\n`));
      return false;
    }
    const out = translator.push(guarded);
    if (out) res.write(out);
    return true;
  };
  try {
    while (true) {
      // 客户端已断开：不再读上游（reader.cancel 已在 close 处理器里触发）
      if (clientDisconnected) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (clientDisconnected) break;
      if (ttfbMs == null) ttfbMs = Date.now() - startedAt;
      const asText = dsmlDecoder.decode(value, { stream: true });

      // ── ★ 拒绝判定阶段（只在上游前 400 字符 / 2000ms 内）
      if (!headWritten && streamRefusalOn) {
        const verdict = refusalGuard.feed(asText);
        if (verdict.decision === "buffer") continue;          // 继续攒，不写 res

        if (verdict.decision === "refusal" && streamRefusalRetried < STREAM_REFUSAL_LIMIT) {
          // 先取消第一路（无论要不要重试，这一路都不再读）：`cancel` 本身是 await 点，
          // 客户端断开正好可能落在这段时间里 —— 下面必须在发出重试请求前重新判定。
          try { await cancelCurrentReader(); } catch { /* 忽略 */ }
          /**
           * ★ 客户端已断开：这一路重试必须在**发出之前**放弃（F7 复审 P1-3，
           *   与 inbound-server 同口径）。拒绝判定发生在缓冲期；上面这次
           *   `await cancelCurrentReader()` 正是 close 事件可能到达的窗口。
           *   原先只在新建 reader 后由循环顶部标志检查兜住 —— 请求本身照样发出，
           *   照样消耗一次上游调用 / 额度。
           *
           *   放在 `streamRefusalRetried += 1` **之前**：没有真正重试，记录就不该写
           *   refusal_retried。
           */
          if (clientDisconnected || res.destroyed) {
            logWarn(
              "gateway",
              `[PURGE] 客户端已断开，放弃拒绝重试（Anthropic 流式，${logFields.provider || "?"}/${result.modelInfo.modelId}，已缓冲 ${verdict.accLen} 字符）`
            );
            await cancelCurrentReader();
            break;
          }
          streamRefusalRetried += 1;
          logWarn(
            "gateway",
            `[PURGE] 检测到流式拒绝输出，第 ${streamRefusalRetried}/${STREAM_REFUSAL_LIMIT} 次重试（Anthropic 流式，${logFields.provider || "?"}/${result.modelInfo.modelId}，已缓冲 ${verdict.accLen} 字符 / ${refusalGuard.elapsedMs}ms）`
          );
          // 追加 nudge 后重发（system + "\n\n" + nudge，不是重新组装）
          const retryBody = buildLoopRetryBody(openaiBuffer, streamRefusalRetried, RETRY_NUDGE);
          const retryAnthropic = buildLoopRetryBody(rawAnthropicBuffer, streamRefusalRetried, RETRY_NUDGE);
          try {
            const retryResult = await callChatUpstream({
              bodyBuffer: retryBody,
              rawAnthropicBuffer: retryAnthropic,
              clientSessionId: readClientSessionId(req.headers),
              inboundModel: parsed.model,
              defaultProvider: deps.defaultProvider,
              groupOnly: deps.groupOnly === true,
              accounts: deps.accounts,
              keyringKey: deps.keyringKey,
              relay: deps.relay,
              persistAccountPatch: deps.persistAccountPatch,
              requestAborted: req,
            });
            result = retryResult;
            upstream = retryResult.upstreamResponse;
            reader = upstream.body.getReader();
            ttfbMs = null;
            // 重试流已换新：清空旧缓冲并关闭拒绝守卫，避免第二路首帧再进拒绝分支把第一次的拒绝原文冲刷出去
            refusalGuard.takeBuffered();
            streamRefusalOn = false;
            continue;   // 重新读第二路流（第二路不再判拒绝，直接透传）
          } catch (err) {
            logWarn("gateway", `[PURGE] 流式拒绝重试失败：${err?.message || err}，原样返回第一次的拒绝内容`);
            // 重试失败 → 把已缓冲的吐出去（不是 502）。
            // ★ 同样必须过 translator（见 emitUpstream 注释）：直写 OpenAI 形帧
            //   会让客户端丢掉缓冲期内的全部内容，包括 tool_call 起始帧。
            ensureHead();
            const flushed = refusalGuard.takeBuffered();
            if (flushed) emitUpstream(flushed);
            break;
          }
        }

        // pass / timeout / 已用尽重试 → 写头 + 吐缓冲 + 之后全部透传
        if (verdict.decision === "refusal") {
          logWarn("gateway", `[PURGE] 流式拒绝已重试 ${STREAM_REFUSAL_LIMIT} 次，原样返回`);
        }
        ensureHead();
        const flushed = verdict.flushed ?? refusalGuard.takeBuffered();
        // ★ 缓冲是上游 OpenAI 形 SSE，必须过 emitUpstream 管线（DSML → 复读 → translator）
        //   再写。曾经直写原始帧（2026-11-14 事故）：Anthropic 客户端认不出 OpenAI 形、
        //   整段丢弃，tool_call 起始帧丢失 → translator 从续帧合成 name="" 的 tool_use。
        if (flushed && !emitUpstream(flushed)) {
          await cancelCurrentReader();
          break;
        }
        continue;   // 当前 chunk 已写，后续走正常路径
      }

      // 非拒绝检测路径（关闭 / 已放行）
      if (!headWritten && !streamRefusalOn) ensureHead();
      if (!emitUpstream(asText)) {
        await cancelCurrentReader();
        break;
      }
    }
    ensureHead();
    // 客户端已断开：守卫 flush 与结束帧一个字节都不写
    if (writableNow()) {
      const flushed = dsmlGuard.flush();
      // 命中复读时结束帧已经发过，残留文本不能再补在后面
      if (flushed && !loopTruncated) res.write(translator.push(flushed));
      res.write(translator.end());
    }
  } catch {
    // 客户端断开
  } finally {
    // 上游 reader 的取消只发生在 close 处理器与读循环退出分支 —— 这里**不**兜底再取消
    // （与 inbound-server 同口径：自变异「去掉 close 里的 cancel」必须能被测试抓住）。
    res.removeListener("close", onClientClose);
    try { res.end(); } catch { /* 客户端已断开 / socket 已销毁 */ }
    if (loopTruncated) {
      const hit = loopGuard.detail();
      logWarn(
        "gateway",
        `[LOOP] 已截断复读输出（Anthropic 流式，${logFields.provider || "?"}/${result.modelInfo.modelId}，重复单元 ${hit?.unit ?? "?"} 字符 × ${hit?.repeats ?? "?"} 次，已产出 ${loopGuard.content().length} 字符）`
      );
    }
    const dsml = dsmlGuard.summary();
    if (dsml.leaked) {
      logWarn(
        "gateway",
        `[DSML] 已拦截上游泄漏的工具标记（Anthropic 流式，${logFields.provider || "?"}/${result.modelInfo.modelId}，吞掉 ${dsml.suppressedBytes}B 正文）`
      );
    }
    // translator.usage 初始为 0；上游没报 usage 时记 null 而不是 0，
    // 否则统计会把这些请求当成「零消耗」，静默少算（见 recordsWithoutUsage）。
    // 注意：OpenAIToAnthropicStream.usage.input_tokens 读的就是上游的 prompt_tokens，
    // 已是 **含缓存** 的总量（Anthropic 形上游经 AnthropicToOpenAIStream 合成过），
    // 这里不能再叠加 cachedTokens，否则输入量被重复计一次。
    /**
     * 客户端中途断开：只记 499 client_aborted（与请求体上传阶段 / 等待首字节
     * 阶段同一口径），不再记 200 —— 同一个请求不能既记成功又记中断。
     * usage / latency 照常带上（断开前嗅探到的用量仍要计入）。
     */
    await appendRequest({
      ...logFields,
      status: clientDisconnected ? 499 : 200,
      latencyMs: Date.now() - startedAt,
      ttfbMs,
      // ★ translator 可能为 null（流式拒绝重试失败时未写过响应头）→ 全部可选链兜底
      promptTokens: translator?.sawUsage ? (translator.usage?.input_tokens ?? null) : null,
      completionTokens: translator?.sawUsage ? (translator.usage?.output_tokens ?? null) : null,
      cachedTokens: translator?.cachedTokens ?? 0,
      cacheCreationTokens: translator?.cacheCreationTokens ?? 0,
      error: [
        clientDisconnected ? "client_aborted" : null,
        loopTruncated ? "repetition_loop_truncated" : null,
        traeErrorTag(upstream),
      ].filter(Boolean).join("+") || null,
    });
  }
}

/** GET /v1/models（OpenAI 形状，带 family/channels 元数据 + 手动分组） */
export async function handleModels(req, res, deps) {
  const auth = await authenticate(req, res, deps);
  if (!auth) return;
  // 只列「有可用账号」的渠道：没有账号的渠道发请求必定 503「暂无可用账号」，
  // 列出来只会诱导客户端去撞墙。与模型页（/api/models）用同一个口径。
  //
  // 注意 `deps.accounts` **不是数组时不启用过滤**：它缺省（未接线 / 老调用方）
  // 不等于「一个账号都没有」——按「没有」处理会把模型列表整个清空，比不过滤危险得多。
  const activeProviders = Array.isArray(deps.accounts)
    ? new Set(
        deps.accounts
          .filter((a) => a.enabled !== false && a.status !== "credential_invalid")
          .map((a) => a.provider)
      )
    : null;
  const catalog = catalogForApi({ activeProviders });
  const data = [];
  // 标准 OpenAI /v1/models 形态：只输出 id/object/created/owned_by。
  // 渠道、倍率等元数据仅管理台使用，不对外暴露。
  if (!deps.groupOnly) {
    for (const provider of catalog.providers) {
      for (const model of provider.models) {
        if (deps.modelAllowed && !deps.modelAllowed(auth, model.fullId)) continue;
        data.push({
          id: model.fullId,
          object: "model",
          created: 0,
          owned_by: provider.id,
        });
      }
    }
  }
  try {
    const groups = await readGroups();
    for (const group of groups) {
      if (deps.modelAllowed && !deps.modelAllowed(auth, group.name) && !deps.modelAllowed(auth, `group/${group.name}`)) continue;
      data.push({
        id: group.name,
        object: "model",
        created: 0,
        owned_by: "group",
      });
    }
  } catch {
    // groups.json 损坏时不影响基础模型列表
  }
  if (deps.groupOnly) {
    sendJson(res, 200, { object: "list", data });
    return;
  }
  try {
    const channels = await readCustomChannels();
    for (const channel of channels) {
      if (!channel.enabled) continue;
      // 生图 / 搜索渠道的模型不走对话路由（resolveCustomModel 只认 kind=chat），
      // 列进 /v1/models 只会诱导客户端去调 chat 然后拿到 404。
      if (channel.kind !== "chat") continue;
      for (const model of channel.models) {
        const id = `custom/${channel.id}/${model}`;
        if (deps.modelAllowed && !deps.modelAllowed(auth, id)) continue;
        data.push({
          id,
          object: "model",
          created: 0,
          owned_by: "custom",
        });
      }
    }
  } catch {
    // custom-channels.json 损坏时忽略
  }
  sendJson(res, 200, { object: "list", data });
}
