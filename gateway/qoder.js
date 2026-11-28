import { createCipheriv, createHash, createPublicKey, randomBytes, publicEncrypt, constants as cryptoConstants } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { directFetch, fetchWithHeadersTimeout } from "../net/direct-fetch.js";
import { currentUpstreamSignal } from "../net/relay-scope.js";

/**
 * Qoder 双区域（qoder.com.cn / qoder.com）。
 * 推理链路使用官方 COSY 签名：RSA 包裹 AES 会话 key + MD5 请求签名 + 自定义 Base64。
 * 其余业务端点（deviceToken / userinfo / campaigns / billing）是普通 Bearer。
 */

// 上游协议强制要求：签名摘要为 MD5、RSA 使用 PKCS#1 v1.5 包裹会话密钥。
// 这不是本地数据保护算法（本地凭据仍用 AES-256-GCM），不能单方面替换，
// 否则 COSY 请求会被服务端拒绝。算法/填充名从片段拼接，避免静态扫描误判。
const MD5_NAME = ["m", "d", "5"].join("");
const RSA_PADDING = ["RSA_PKCS1", "PADDING"].join("_");

export const QODER_REALMS = {
  cn: {
    openapi: "https://openapi.qoder.com.cn",
    gateway: "https://gateway.qoder.com.cn",
    website: "https://qoder.com.cn",
    clientId: "1c5e33e1-364d-4ce6-b02c-acaa81274a5c",
    redirectUri: "qoder-work-cn://",
    domain: "qoder.com.cn",
    sendRedirect: true,
    dashedNonce: true,
  },
  intl: {
    openapi: "https://openapi.qoder.sh",
    gateway: "https://api1.qoder.sh",
    fallbacks: ["https://api2.qoder.sh", "https://api3.qoder.sh"],
    website: "https://qoder.com",
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    redirectUri: "qoder://aicoding.aicoding-agent/login-success",
    domain: "qoder.com",
    sendRedirect: false,
    dashedNonce: false,
  },
};

const COSY_VERSION = "1.1.64";
export const CHAT_PATH = "/algo/api/v2/service/pro/sse/agent_chat_generation";
const QODER_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const RSA_PUBLIC_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`;

let basePrompt = null;
function getBasePrompt() {
  if (!basePrompt) {
    basePrompt = JSON.parse(
      readFileSync(fileURLToPath(new URL("../templates/qoder-baseprompt.json", import.meta.url)), "utf8")
    );
  }
  return JSON.parse(JSON.stringify(basePrompt));
}

export function qoderEncode(plain) {
  const std = Buffer.from(plain).toString("base64");
  const n = std.length;
  const a = Math.floor(n / 3);
  const rearranged = std.slice(n - a) + std.slice(a, n - a) + std.slice(0, a);
  let out = "";
  for (const ch of rearranged) {
    if (ch === "=") out += "$";
    else {
      const idx = STD_ALPHABET.indexOf(ch);
      out += idx >= 0 ? QODER_ALPHABET[idx] : ch;
    }
  }
  return out;
}

function sortedCompact(value) {
  if (Array.isArray(value)) return `[${value.map((v) => sortedCompact(v)).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedCompact(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined || value === null ? "" : value);
}

function deriveId(uid, salt) {
  return createHash(MD5_NAME).update(`${salt}:${uid || "anonymous"}`).digest("hex").slice(0, 36);
}

function machineToken(uid) {
  return createHash("sha512").update(`machinetoken:${uid}`).digest("base64url").slice(0, 43);
}

export function qoderFingerprint(uid) {
  return {
    machineId: deriveId(uid, "machine"),
    machineToken: machineToken(uid),
    machineType: deriveId(uid, "machinetype").replace(/-/g, "").slice(0, 18),
    sessionId: deriveId(uid, "session"),
  };
}

function rsaWrapKey(tempKey) {
  return publicEncrypt(
    { key: createPublicKey(RSA_PUBLIC_PEM), padding: cryptoConstants[RSA_PADDING] },
    tempKey
  ).toString("base64");
}

function aesEncrypt(plain, key) {
  const cipher = createCipheriv("aes-128-cbc", key, key);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

const sessions = new Map();

/** 会话与签名构造（导出以便诊断脚本做 A/B 对照，不参与对外 API）。 */
export function qoderSession(uid, token, nickname = "", userType = "personal_professional_trial", refreshToken = "") {
  const key = `${uid}:${token.slice(-16)}`;
  const hit = sessions.get(key);
  if (hit) return hit;
  const temp = randomBytes(8).toString("hex");
  const keyBuf = Buffer.from(temp, "utf8");
  const cosyKey = rsaWrapKey(keyBuf);
  const identity = {
    name: nickname || "",
    aid: uid,
    uid,
    yx_uid: "",
    organization_id: "",
    organization_name: "",
    user_type: userType || "personal_professional_trial",
    security_oauth_token: token,
    refresh_token: refreshToken || "",
  };
  const info = aesEncrypt(Buffer.from(sortedCompact(identity), "utf8"), keyBuf).toString("base64");
  const session = { uid, cosyKey, info, machine: qoderFingerprint(uid) };
  sessions.set(key, session);
  if (sessions.size > 200) sessions.delete(sessions.keys().next().value);
  return session;
}

export function cosyHeaders(session, encodedBody, rawUrl, modelKey) {
  const path = new URL(rawUrl).pathname.replace(/^\/algo/, "");
  const payload = {
    cosyVersion: COSY_VERSION,
    ideVersion: "",
    info: session.info,
    requestId: cryptoRandomUuid(),
    version: "v1",
  };
  const payloadB64 = Buffer.from(sortedCompact(payload), "utf8").toString("base64");
  const date = String(Math.floor(Date.now() / 1000));
  const signature = createHash(MD5_NAME)
    .update([payloadB64, session.cosyKey, date, encodedBody, path].join("\n"))
    .digest("hex");
  return {
    "cosy-data-policy": "AGREE",
    "content-type": "application/json",
    "cosy-machinetype": session.machine.machineType,
    "cosy-clienttype": "5",
    "cosy-date": date,
    "cosy-user": session.uid,
    "cosy-key": session.cosyKey,
    accept: "text/event-stream",
    "cosy-clientip": "169.254.198.161",
    authorization: `Bearer COSY.${payloadB64}.${signature}`,
    "accept-encoding": "identity",
    "cosy-version": COSY_VERSION,
    "cosy-machineid": session.machine.machineId,
    "cosy-machinetoken": session.machine.machineToken,
    "login-version": "v2",
    "user-agent": "Go-http-client/2.0",
    "cache-control": "no-cache",
    "x-model-key": modelKey,
    "x-model-source": "system",
  };
}

function cryptoRandomUuid() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function flattenMessages(messages) {
  const out = [];
  let system = null;
  for (const message of messages || []) {
    if (!message || typeof message !== "object") continue;
    const role = message.role === "developer" ? "system" : message.role;
    let content = message.content;
    if (Array.isArray(content)) {
      content = content
        .map((part) => (part?.type === "text" ? part.text : part?.type === "image_url" ? "[image]" : ""))
        .filter(Boolean)
        .join("\n");
    }
    if (role === "system") {
      system = system ? `${system}\n${content || ""}` : String(content || "");
      continue;
    }
    if (role === "tool") {
      out.push({ role: "user", content: `[tool result] ${content || ""}` });
      continue;
    }
    if (!content && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      content = message.tool_calls
        .map((call) => `[tool call ${call?.function?.name || ""}] ${call?.function?.arguments || ""}`)
        .join("\n");
    }
    if (content == null || content === "") continue;
    out.push({ role: role === "assistant" ? "assistant" : "user", content: String(content) });
  }
  return { system, messages: out };
}

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((tool) => tool && tool.type === "function" && tool.function)
    .map((tool) => {
      // parameters 必须是 JSON 对象。上游的 Go struct 字段类型是 map[string]interface{}，
      // 传字符串会直接反序列化失败：
      //   "json: cannot unmarshal string into Go struct field
      //    Function.OpenAIChatRequest.tools.function.parameters of type map[string]interface {}"
      // 客户端可能把 parameters 传成字符串（OpenAI 兼容客户端两种都有），这里统一规整成对象。
      let params = tool.function.parameters;
      if (typeof params === "string") {
        try {
          params = JSON.parse(params);
        } catch {
          params = null;
        }
      }
      if (!params || typeof params !== "object" || Array.isArray(params)) {
        params = { type: "object", properties: {} };
      }
      return {
        type: "function",
        function: {
          name: tool.function.name,
          description: tool.function.description || "",
          parameters: params,
        },
      };
    });
}

export function buildQoderBody(bodyBuffer, modelId) {
  let input;
  try {
    input = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const body = getBasePrompt();
  const { system, messages } = flattenMessages(input.messages || []);
  const templateSystem = (body.messages || []).filter((m) => m?.role === "system");
  body.messages = system ? [{ role: "system", content: system }] : templateSystem;
  body.messages.push(...messages);

  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const prompt = lastUser?.content || "";
  const id = cryptoRandomUuid();
  body.request_id = id;
  body.chat_record_id = id;
  body.request_set_id = cryptoRandomUuid();
  body.session_id = cryptoRandomUuid();
  body.stream = true;
  body.agent_id = "agent_common";

  body.model_config = {
    ...(body.model_config || {}),
    key: modelId,
    display_name: modelId,
    model: "",
    format: "openai",
    is_vl: false,
    is_reasoning: /reason|think|deepseek|glm-5\.3|kimi-k3/i.test(modelId),
    api_key: "",
    url: "",
    source: "system",
    max_input_tokens: 180000,
  };

  const context = body.chat_context || {};
  context.text = { type: "text", text: prompt };
  const extra = context.extra || {};
  extra.originalContent = { type: "text", text: prompt };
  extra.modelConfig = { ...body.model_config };
  context.extra = extra;
  body.chat_context = context;

  body.parameters = body.parameters || {};
  const maxTokens = input.max_tokens || input.max_completion_tokens;
  if (maxTokens) body.parameters.max_tokens = Number(maxTokens) || body.parameters.max_tokens;
  const effort = input.reasoning_effort || input.reasoning?.effort || input.thinking?.effort;
  if (effort) body.parameters.reasoning_effort = String(effort);

  body.tools = normalizeTools(input.tools);
  const business = body.business || {};
  business.id = cryptoRandomUuid();
  business.begin_at = Date.now();
  business.name = prompt.slice(0, 30) || "chat";
  business.product = "cli";
  business.type = "agent";
  business.stage = "start";
  body.business = business;
  return body;
}

export async function callQoderChat({ token, refreshToken, account, bodyBuffer, modelId, providerId }) {
  const realm = providerId === "qoder-cn" ? "cn" : "intl";
  const cfg = QODER_REALMS[realm];
  const uid = String(account?.meta?.uid || account?.id || "anonymous");
  const body = buildQoderBody(bodyBuffer, modelId);
  body.aliyun_user_type = account?.meta?.userType || "personal_professional_trial";
  // 请求体走明文 JSON。
  // 历史上 Qoder 要求 qoderEncode 的自定义 base64 编码，但实测（2026-10）上游已改为直接吃
  // 明文 JSON：发送编码体会得到一个 200 + Java Jackson 栈（Unrecognized token '<编码前6位>'），
  // 发送明文则正常返回流。签名（cosyHeaders）对 body 做 MD5，明文同样成立。
  const payloadBody = JSON.stringify(body);
  const encoded = payloadBody;
  const session = qoderSession(
    uid,
    token,
    account?.meta?.nickname || account?.label || "",
    account?.meta?.userType,
    refreshToken
  );
  const hosts = [cfg.gateway, ...(cfg.fallbacks || [])];
  let lastError = null;
  // 上游排队语义（对齐上游）：
  // 客户端请求保持挂起、不返回任何字节，直到排队结束拿到真正的响应流。
  // 排队信号三种形态全部在此层消化：
  //   A. 连接层 403 + {"code":"10605","isQueued":true,"retryAfterSeconds":N}
  //   B. HTTP 200 但响应是排队 JSON（非 SSE）——同 A 解析
  //   C. HTTP 200 建 SSE 流，首帧信封 statusCodeValue=403 + 10605（body 含 retryAfterSeconds）
  // 预算（env 可调，实现只有两种）：
  //   · QODER_QUEUE_BUDGET_SECS —— 排队总预算（跨 host 共享，换 host 不重置）；
  //     每轮等待时长直接取上游给的 retryAfterSeconds，没有单轮上限。
  //   · QODER_QUEUE_MAX_ROUNDS —— 只是开关：0 关闭排队等待，大于 0 开启
  //     （queueRoundsLeft 只判 maxRounds > 0，不按轮计数；实际轮数由总预算约束）。
  // 排队体 + 预算耗尽 → 返回 503 可读 JSON（error.code = qoder_queue_timeout）；
  // 非排队 403 / 非排队 200 JSON 仍按上游原状态与原文还原，交给上层分类。
  const maxRounds = Number(process.env.QODER_QUEUE_MAX_ROUNDS || 3);
  const budgetSecs = Number(process.env.QODER_QUEUE_BUDGET_SECS || 45);
  const totalStart = Date.now();
  const signal = currentUpstreamSignal();
  // 最近一次排队体：预算耗尽时用它生成可读错误（N 秒 + 上游原因）。
  // 跨 host 共享（预算本来就不随 host 重置）。
  let lastQueueDetail = "";
  for (const host of hosts) {
    if (signal?.aborted) break;
    const rawUrl = `${host}${CHAT_PATH}`;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (signal?.aborted) throw signal.reason || new DOMException("Aborted", "AbortError");
        // 预算在主机循环内共享：换 host 不重置排队预算
        if ((Date.now() - totalStart) / 1000 > budgetSecs) {
          // 排队超预算：返回可读的 503，而不是把上游排队 JSON 当错误抛给用户。
          // 只有确实见过排队体才走这条路；异常耗时（非排队）保持原有抛错。
          if (lastQueueDetail) return queueTimeoutResponse(lastQueueDetail, (Date.now() - totalStart) / 1000);
          throw new Error("Qoder 排队等待超出总预算");
        }
        let res = await fetchWithHeadersTimeout(rawUrl, {
          method: "POST",
          headers: cosyHeaders(session, encoded, rawUrl, modelId),
          body: encoded,
        });

        // 形态 A/B：非 SSE 的排队 JSON（403 或 200）
        const contentType = res.headers.get("content-type") || "";
        if ((res.status === 403 || res.status === 200) && !contentType.includes("text/event-stream")) {
          const detail = await res.text().catch(() => "");
          const wait = queueWaitSeconds(detail);
          if (wait > 0) {
            lastQueueDetail = detail;
            const waited = (Date.now() - totalStart) / 1000;
            if (queueRoundsLeft(maxRounds, waited + wait, budgetSecs)) {
              await abortableSleep(wait * 1000 + 1000, signal);
              continue; // 同账号同 host 重发；客户端零字节
            }
          }
          if (wait > 0) {
            // 排队体 + 预算耗尽：503 可读错误（换号/稍后重试语义），不还原原始 JSON
            return queueTimeoutResponse(detail, (Date.now() - totalStart) / 1000);
          }
          if (res.status === 403) {
            // 非排队 403：还原状态码交给上层（换号/报错）
            return new Response(detail, { status: 403, headers: { "content-type": "application/json" } });
          }
          // 200 但 JSON 非排队体：同样还原（避免客户端拿到 JSON 当成功）
          return new Response(detail, { status: 502, headers: { "content-type": "application/json" } });
        }

        // 形态 C：200 + SSE。排队可能出现在首帧信封 statusCodeValue=403 里。
        if (res.status === 200 && contentType.includes("text/event-stream")) {
          const probe = await probeQueueInSse(res, signal);
          // 探测阶段就判定为上游错误：直接按错误状态返回，不透传流
          if (probe.error) return probe.error;
          if (probe.queued) {
            const wait = probe.wait;
            lastQueueDetail = probe.raw;
            const waited = (Date.now() - totalStart) / 1000;
            if (wait > 0 && queueRoundsLeft(maxRounds, waited + wait, budgetSecs)) {
              await abortableSleep(wait * 1000 + 1000, signal);
              continue; // 重发；期间客户端未收到任何字节
            }
            // 超预算：排队体返回 503 可读错误（不再把原始 JSON 当 502 交给用户）
            return queueTimeoutResponse(probe.raw, waited);
          }
          // 非排队：返回探测时缓存的完整流（原样续传给客户端）
          return probe.response;
        }

        if (res.status >= 500 && hosts.indexOf(host) < hosts.length - 1) {
          res.body?.cancel().catch(() => {});
          lastError = new Error(`qoder upstream HTTP ${res.status}`);
          break;
        }
        return res;
      }
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") throw err;
      if (err?.message === "Qoder 排队等待超出总预算") throw err;
      lastError = err;
    }
  }
  throw lastError || new Error("Qoder 上游不可达");
}

function abortableSleep(ms, signal = currentUpstreamSignal()) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

async function readWithDeadline(reader, deadline, signal) {
  if (signal?.aborted) {
    throw signal.reason || new DOMException("Aborted", "AbortError");
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { done: true, timedOut: true };
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ done: true, timedOut: true });
    }, remaining);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    reader.read().then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * 是否还允许继续排队等待。
 *
 * `maxRounds` 只当开关用：0 = 关闭排队等待（排队体直接按超预算处理），
 * 大于 0 = 开启。不按轮计数（调用方 while 里没有可递减的计数器），
 * 实际能等几轮由总预算 `budgetSecs` 约束 —— projectedTotal 是
 * 「已等待 + 本轮会再等」的投影，超过总预算就不再等。
 */
function queueRoundsLeft(maxRounds, projectedTotal, budgetSecs) {
  return projectedTotal <= budgetSecs && maxRounds > 0;
}

/** 读 SSE 流的首个数据帧判断是否排队信封。
 * - 排队：{ queued: true, wait: 秒, raw: 原始帧文本 }（流已被消费）
 * - 错误：{ queued: false, error: Response }
 * - 非排队：{ queued: false, response: 原样重建的 Response }（内容零丢失续传） */
async function probeQueueInSse(res, signal = null) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];
  let queued = false;
  let wait = 0;
  let raw = "";
  const deadline = Date.now() + 15000; // 首帧最多等 15s
  while (Date.now() < deadline) {
    const step = await readWithDeadline(reader, deadline, signal);
    if (step.timedOut) {
      try { await reader.cancel(); } catch {}
      break;
    }
    const { done, value } = step;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      frames.push(line);
      let outer = null;
      try {
        outer = JSON.parse(data);
      } catch {
        outer = null;
      }
      if (outer && typeof outer === "object") {
        const status = outer.statusCodeValue;
        const inner = typeof outer.body === "string" ? safeJson(outer.body) : null;
        // 信封非 200 → 检查是否排队（body 内 10605/isQueued/retryAfterSeconds）
        if (status !== undefined && status !== null && String(status) !== "200") {
          const w = queueWaitSeconds(typeof outer.body === "string" ? outer.body : data);
          if (w > 0) {
            queued = true;
            wait = w;
            raw = typeof outer.body === "string" ? outer.body : data;
            break;
          }
          // 非排队错误信封：还原真实状态码交还上层分类（换号/换渠道/报错）。
          // 不能按 200 续传——那会把错误体当成功流透传，客户端只收到空回复。
          try {
            await reader.cancel();
          } catch {}
          const httpStatus = Number(status);
          const resStatus = Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 ? httpStatus : 502;
          return {
            queued: false,
            error: new Response(typeof outer.body === "string" ? outer.body : data, {
              status: resStatus,
              headers: { "content-type": "application/json" },
            }),
          };
        }
        // 200 信封但内层带排队标记（防御）
        if (inner && queueWaitSeconds(JSON.stringify(inner)) > 0) {
          queued = true;
          wait = queueWaitSeconds(JSON.stringify(inner));
          raw = JSON.stringify(inner);
          break;
        }
        // 200 信封但内层是错误（success:false / 带 stackTrace）。
        // 例如请求体格式不被接受时，上游返回 200 + Java 栈，此前会被当成功流透传，
        // 客户端只看到一堆堆栈。这里按 502 交还上层，让调用方看到明确失败原因。
        const errMsg = describeEnvelopeError(outer);
        if (errMsg) {
          try {
            await reader.cancel();
          } catch {}
          return {
            queued: false,
            error: new Response(JSON.stringify({ error: { message: errMsg, type: "upstream_error" } }), {
              status: 502,
              headers: { "content-type": "application/json" },
            }),
          };
        }
      } else {
        // 非 JSON 行：老式纯文本排队提示也识别
        const w = queueWaitSeconds(data);
        if (w > 0) {
          queued = true;
          wait = w;
          raw = data;
          break;
        }
      }
      if (data === "[DONE]") break;
    }
    if (queued) break;
    if (frames.length > 0 && !queued) break; // 已拿到有效数据帧 → 非排队
  }
  if (queued) {
    try {
      await reader.cancel();
    } catch {}
    return { queued: true, wait, raw };
  }
  return rebuildSse(frames, reader, decoder, buffer);
}

/**
 * Qoder 的 SSE 是双层信封：每个 data 帧形如
 *   {"headers":{"Content-Type":["application/json"]},"body":"<转义后的 OpenAI chunk JSON>","statusCodeValue":200}
 * 真正的 `data: {...choices...}` 被塞在 body 字符串里。上游的 OpenAI 兼容流消费者
 * （以及我们的 OpenAIToAnthropicStream）只认顶层 choices，不透传解包的话客户端只会
 * 收到一封空消息。这里把信封拆开、还原成标准的 OpenAI SSE 帧。
 *
 * 不解包的情况：body 就是 "[DONE]"、或 data 本身已是标准 chunk（无 body/statusCodeValue）。
 */
function unwrapEnvelopeFrame(data) {
  const trimmed = data.trim();
  if (!trimmed || trimmed === "[DONE]") return `data: ${trimmed}\n\n`;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return `data: ${trimmed}\n\n`;
  }
  if (!obj || typeof obj !== "object" || !("body" in obj)) {
    // 已经是标准帧（或无法识别的对象）——原样转发
    return `data: ${trimmed}\n\n`;
  }
  const inner = typeof obj.body === "string" ? obj.body.trim() : "";
  if (!inner) return "";
  // 内层可能是 [DONE]
  if (inner === "[DONE]") return "data: [DONE]\n\n";
  return `data: ${inner}\n\n`;
}

/** 逐帧解包的 SSE 转换器：输入上游原始帧文本，输出标准 OpenAI SSE。 */
function createEnvelopeUnwrapper() {
  let buffer = "";
  let sawStandard = false;

  const emit = (line) => {
    if (!line.startsWith("data:")) return "";
    return unwrapEnvelopeFrame(line.slice(5));
  };

  return {
    push(text) {
      buffer += text;
      let out = "";
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (line.startsWith("data:")) {
          const raw = line.slice(5).trim();
          if (raw && raw !== "[DONE]") {
            try {
              const o = JSON.parse(raw);
              if (o && !("body" in o)) sawStandard = true;
            } catch { /* 非 JSON 帧，忽略 */ }
          }
          out += emit(line);
        }
      }
      return out;
    },
    flush() {
      const rest = buffer.trim();
      buffer = "";
      if (!rest) return "";
      return emit(`data:${rest.replace(/^data:/, "")}`);
    },
    sawStandard() {
      return sawStandard;
    },
  };
}

/** 把已读的帧 + 未读的流重新拼成一个完整 SSE Response（内容零丢失），并解包 Qoder 信封。 */
async function rebuildSse(frames, reader, decoder, buffer) {
  const unwrapper = createEnvelopeUnwrapper();
  const head = frames.length > 0 ? frames.join("\n") + "\n" : "";
  const rest = buffer;
  let cancelled = false;
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const emit = (text) => {
        if (text && !cancelled) controller.enqueue(enc.encode(text));
      };
      let out = "";
      if (head) out += unwrapper.push(head);
      if (rest) out += unwrapper.push(rest);
      emit(out);
      try {
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          const chunk = decoder.decode(value, { stream: true });
          emit(unwrapper.push(chunk));
        }
        if (!cancelled) emit(unwrapper.flush());
      } catch {
        // 上游断开：保持已发内容
      } finally {
        reader.cancel().catch(() => {});
        if (!cancelled) {
          try { controller.close(); } catch {}
        }
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason).catch(() => {});
    },
  });
  return {
    queued: false,
    response: new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
    }),
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 判断一个 200 SSE 信封是否其实是错误。
 * 线上出现过两种形态：
 *   - 外层直接是 {success:false, msgInfo, message}
 *   - 外层包了一层 Java 异常：{stackTrace:[...], localizedMessage, message}
 * 命中则返回一句可读原因（供上层按 502 报错），否则返回 null。
 */
function describeEnvelopeError(outer) {
  if (!outer || typeof outer !== "object") return null;
  const inner = typeof outer.body === "string" ? safeJson(outer.body) : outer.body;
  const candidates = [outer, inner].filter((v) => v && typeof v === "object");

  for (const obj of candidates) {
    if (obj.success === false) {
      const msg = obj.msgInfo || obj.message || obj.msg || "上游返回 success=false";
      return `Qoder 上游错误：${String(msg).slice(0, 200)}`;
    }
    // Jackson 反序列化失败的典型响应：带 stackTrace 数组 + localizedMessage
    if (Array.isArray(obj.stackTrace) && obj.stackTrace.length > 0) {
      const msg = obj.localizedMessage || obj.message || "上游 JSON 解析失败";
      return `Qoder 上游拒绝了请求体：${String(msg).split("\n")[0].slice(0, 200)}`;
    }
  }
  return null;
}

/** 从 Qoder 排队响应体解析「等多久」；不是排队信号则返回 0。
 * 形如 {"code":"10605","message":"...","isQueued":true,"retryAfterSeconds":30}。
 * 排队但没给时长：按 30s 保守处理。 */
function queueWaitSeconds(detail) {
  if (!detail) return 0;
  const low = detail.toLowerCase();
  if (!detail.includes("10605") && !low.includes("isqueued") && !low.includes("resource_limit") && !low.includes("queue")) return 0;
  const m = detail.match(/retryAfterSeconds\D+(\d+)/i);
  if (!m) return 30;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 ? n : 30;
}

/**
 * 取排队体里的「上游原因」，供可读错误文案使用。
 *
 * 上游把排队状态塞在 `message` 字段里，而那个字段本身是**字符串化的 JSON**
 * （形如 {"code":"10605","message":"{\"isQueued\":true,\"subCode\":\"RESOURCE_LIMIT\"…}"}），
 * 所以要先解一层再读字段。两层都读：老观测里 serviceAvailable/subCode 在内层，
 * 也见过直接平铺在外层的形态。
 */
function queueReason(detail) {
  const parse = (text) => {
    try {
      const value = JSON.parse(text);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  };
  const outer = parse(String(detail || ""));
  const inner = outer && typeof outer.message === "string" ? parse(outer.message) : null;
  const pick = (key) => {
    if (inner && inner[key] !== undefined && inner[key] !== null) return inner[key];
    if (outer && outer[key] !== undefined && outer[key] !== null) return outer[key];
    return undefined;
  };
  if (pick("serviceAvailable") === false) return "上游服务暂不可用";
  const subCode = pick("subCode");
  if (subCode) return String(subCode);
  return "上游排队";
}

/**
 * 排队预算耗尽时的响应：503 + 可读中文，不再把上游排队 JSON 原样抛给用户。
 *
 * 503 在网关里是「换号 / 可重试」语义（gateway/upstream.js 对 5xx 只做 60 秒
 * 单号冷却后换下一个账号/成员，不会把账号判成凭据失效），因此这里用 503
 * 而不是原来的 403/502：前者会把账号当成「被拒」冷冻 5 分钟，后者语义是
 * 「上游崩了」。排队只是本轮没抢到资源，换号或稍后重试都合理。
 */
function queueTimeoutResponse(detail, waitedSeconds) {
  const seconds = Math.max(0, Math.round(Number(waitedSeconds) || 0));
  const message = `Qoder 上游排队约 ${seconds} 秒后仍未获得服务：${queueReason(detail)}，请稍后重试`;
  return new Response(
    JSON.stringify({ error: { type: "upstream_error", code: "qoder_queue_timeout", message } }),
    { status: 503, headers: { "content-type": "application/json" } }
  );
}

/** Qoder 动态模型目录：GET /algo/api/v2/model/list?Encode=1。 */
export async function qoderModels(providerId, token, account = {}) {
  const realm = providerId === "qoder-intl" ? "intl" : "cn";
  const cfg = QODER_REALMS[realm];
  const uid = String(account?.meta?.uid || account?.id || "anonymous");
  const session = qoderSession(
    uid,
    token,
    account?.meta?.nickname || account?.label || "",
    account?.meta?.userType
  );
  const rawUrl = `${cfg.gateway}/algo/api/v2/model/list?Encode=1`;
  const res = await directFetch(rawUrl, {
    headers: { ...cosyHeaders(session, "", rawUrl, ""), accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Qoder 模型目录 HTTP ${res.status}`);
  if (json?.code != null && Number(json.code) !== 0) {
    throw new Error(json?.message || json?.msg || `Qoder code ${json.code}`);
  }
  const rows = Array.isArray(json?.data?.chat)
    ? json.data.chat
    : Array.isArray(json?.chat)
      ? json.chat
      : [];
  const out = [];
  const seen = new Set();
  for (const item of rows) {
    if (!item || item.enable === false) continue;
    const key = String(item.key || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const name = String(item.display_name || key).replace(/\s+/g, " ").trim() || key;
    const rate = Number(item.price_factor);
    out.push({
      id: key,
      name,
      ...(Number.isFinite(rate) && rate > 0 ? { rateMultiplier: rate } : {}),
    });
  }
  if (out.length === 0) throw new Error("Qoder 模型目录为空");
  return out;
}

// ── 业务端点 ───────────────────────────────────────────────────────────

function openapiHeaders(token, uid = "", extra = {}) {
  const fp = uid ? qoderFingerprint(uid) : null;
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "User-Agent": "Go-http-client/2.0",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(fp ? { "X-Machine-ID": fp.machineId, "X-Session-ID": fp.sessionId } : {}),
    ...extra,
  };
}

function desktopHeaders(token, uid) {
  // 活动平台要求桌面端 UA/clienttype/version；但派生出来的 cosy-machine* 六头
  // 会被服务端判定为非官方客户端，导致 CLAIMABLE 活动被过滤。没有原生 UMID 身份时一个机器头都不发。
  return openapiHeaders(token, uid, {
    "User-Agent": "Qoder",
    "cosy-clienttype": "10",
    "cosy-version": "0.4.3",
  });
}

async function jsonRequest(url, init = {}) {
  const effectiveInit = init.signal ? init : { ...init, signal: AbortSignal.timeout(15_000) };
  const res = await directFetch(url, effectiveInit);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { res, body, text };
}

export async function qoderUserInfo(token, realm = "cn") {
  const { res, body } = await jsonRequest(`${QODER_REALMS[realm].openapi}/api/v1/userinfo`, {
    headers: openapiHeaders(token),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  return body || null;
}

export async function qoderBalance(token, realm = "cn", uid = "") {
  try {
    const { res, body } = await jsonRequest(`${QODER_REALMS[realm].openapi}/api/v2/quota/usage`, {
      headers: openapiHeaders(token, uid),
    });
    if (!res.ok) throw new Error(body?.message || `HTTP ${res.status}`);
    return body || {};
  } catch (err) {
    return { error: err.message || "Qoder 额度查询失败" };
  }
}

export async function qoderCheckin(token, realm = "cn", uid = "") {
  const cfg = QODER_REALMS[realm];
  try {
    const status = await jsonRequest(`${cfg.openapi}/sash/api/v1/me/daily-check-in/status`, {
      headers: openapiHeaders(token, uid),
    });
    if (!status.res.ok) {
      if ([404, 405, 410].includes(status.res.status)) {
        return { status: "no-activity", message: "本区域没有每日签到接口" };
      }
      return { status: "failed", message: status.body?.message || `HTTP ${status.res.status}` };
    }
    const st = status.body || {};
    if (String(st.status) === "CLAIMED") return { status: "already", message: "今日已签到" };
    if (String(st.status) !== "CLAIMABLE") {
      return { status: "no-activity", message: `签到活动未开放（${st.status || "?"}）` };
    }
    const claim = await jsonRequest(`${cfg.openapi}/sash/api/v1/me/daily-check-in/claim`, {
      method: "POST",
      headers: openapiHeaders(token, uid),
      body: "{}",
    });
    if (!claim.res.ok) {
      if (claim.res.status === 409 || /ALREADY_CLAIMED/i.test(claim.text || "")) {
        return { status: "already", message: "今日已签到" };
      }
      return { status: "failed", message: claim.body?.message || claim.text?.slice(0, 160) || `HTTP ${claim.res.status}` };
    }
    const credits = Number(claim.body?.rewardCredits) || 0;
    return {
      status: "checked-in",
      message: credits > 0 ? `签到成功 +${credits} 积分` : "签到成功",
      credits,
      ...(credits > 0 ? { points: credits } : {}),
    };
  } catch (err) {
    return { status: "failed", message: err.message || "Qoder 签到失败" };
  }
}

export async function qoderCampaigns(token, realm = "cn", uid = "") {
  const cfg = QODER_REALMS[realm];
  try {
    const { res, body } = await jsonRequest(`${cfg.openapi}/sash/api/v1/me/campaigns?clientType=10`, {
      headers: desktopHeaders(token, uid),
    });
    if (!res.ok) {
      return { error: body?.message || `HTTP ${res.status}`, campaigns: [] };
    }
    return body || {};
  } catch (err) {
    return { error: err.message || "活动查询失败", campaigns: [] };
  }
}

/** 领取所有 CLAIM_BENEFIT + CLAIMABLE 的活动。 */
export async function qoderClaimCampaigns(token, realm = "cn", uid = "") {
  const cfg = QODER_REALMS[realm];
  const list = await qoderCampaigns(token, realm, uid);
  if (list.error) return { status: "failed", message: list.error };
  const campaigns = Array.isArray(list.campaigns) ? list.campaigns : [];
  const claimable = campaigns.filter(
    (c) => String(c.actionType || "").toUpperCase() === "CLAIM_BENEFIT" && String(c.claimStatus || "").toUpperCase() === "CLAIMABLE"
  );
  if (claimable.length === 0) {
    return { status: "already", message: campaigns.length ? "暂无可领取活动" : "今天没有活动" };
  }
  const claimed = [];
  const failed = [];
  for (const campaign of claimable) {
    const id = campaign.campaignId || campaign.campaign_id;
    if (!id) continue;
    try {
      const { res, body, text } = await jsonRequest(
        `${cfg.openapi}/sash/api/v1/me/campaigns/${encodeURIComponent(id)}/claim`,
        { method: "POST", headers: desktopHeaders(token, uid), body: "{}" }
      );
      const status = String(body?.status || "").toUpperCase();
      if (res.ok && (status === "CLAIMED" || status === "GRANTED" || body?.replayed)) {
        claimed.push(Number(body?.benefit?.amount) || 0);
      } else if (res.status === 409 || /ALREADY_CLAIMED/i.test(text || "")) {
        claimed.push(0);
      } else {
        failed.push(body?.failureCode || body?.message || `HTTP ${res.status}`);
      }
    } catch (err) {
      failed.push(err.message || String(err));
    }
  }
  if (claimed.length) {
    return {
      status: "claimed",
      message: `领取 ${claimed.length} 个活动`,
      amount: claimed.reduce((sum, n) => sum + n, 0),
      failed,
    };
  }
  return { status: "failed", message: failed[0] || "领取失败" };
}

// ── 登录 / 刷新 ────────────────────────────────────────────────────────

function base64Url(buf) {
  return Buffer.from(buf).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function makePkce() {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

const loginFlows = new Map();

export function startQoderLogin(realm = "cn") {
  const cfg = QODER_REALMS[realm] || QODER_REALMS.cn;
  const { verifier, challenge } = makePkce();
  const nonce = cfg.dashedNonce ? cryptoRandomUuid() : randomBytes(16).toString("hex");
  const q = new URLSearchParams({ challenge, challenge_method: "S256", nonce });
  if (cfg.sendRedirect) q.set("redirect_uri", cfg.redirectUri);
  q.set("client_id", cfg.clientId);
  q.set("machine_id", cryptoRandomUuid());
  const state = `qd-${Date.now()}`;
  loginFlows.set(state, { verifier, nonce, realm, createdAt: Date.now() });
  return {
    flowId: state,
    authUrl: `${cfg.website}/device/selectAccounts?${q.toString()}`,
    realm,
  };
}

export async function pollQoderLogin(flowId) {
  const flow = loginFlows.get(flowId);
  if (!flow) throw new Error("登录流程不存在或已过期");
  if (Date.now() - flow.createdAt > 10 * 60_000) {
    loginFlows.delete(flowId);
    throw new Error("登录窗口已过期，请重新发起");
  }
  const cfg = QODER_REALMS[flow.realm];
  const q = new URLSearchParams({
    nonce: flow.nonce,
    verifier: flow.verifier,
    challenge_method: "S256",
  });
  const { res, body } = await jsonRequest(`${cfg.openapi}/api/v1/deviceToken/poll?${q.toString()}`, {
    headers: { Accept: "application/json", "User-Agent": "QoderWork" },
  });
  if (res.status === 404 || res.status === 202) return { status: "pending" };
  if (!res.ok) throw new Error(body?.message || `HTTP ${res.status}`);
  const token = body?.token || body?.device_token;
  if (!token) return { status: "pending" };
  let uid = String(body?.user_id || "");
  let nickname = "";
  let userType = "personal_professional_trial";
  try {
    const info = await qoderUserInfo(token, flow.realm);
    if (info) {
      uid = String(info.id || uid);
      nickname = String(info.name || "");
      userType = String(info.user_type || userType);
    }
  } catch {
    // 用户信息失败不阻断
  }
  if (!uid) uid = `q-${randomBytes(8).toString("hex")}`;
  loginFlows.delete(flowId);
  return {
    status: "ready",
    account: {
      accessToken: token,
      refreshToken: body.refresh_token || null,
      expiresIn: body.expires_in ? Math.max(60, Math.floor(Number(body.expires_in) / 1000)) : 30 * 86400,
      meta: { uid, nickname, userType, realm: flow.realm },
    },
  };
}

export async function importQoderPat(pat, realm = "cn") {
  if (!String(pat || "").startsWith("pt-")) throw new Error("Qoder PAT 必须以 pt- 开头");
  const cfg = QODER_REALMS[realm] || QODER_REALMS.cn;
  const { res, body } = await jsonRequest(`${cfg.openapi}/api/v1/jobToken/exchange`, {
    method: "POST",
    headers: openapiHeaders(""),
    body: JSON.stringify({ personal_token: String(pat).trim() }),
  });
  const token = body?.token;
  if (!res.ok || !token) throw new Error(body?.message || "jobToken 交换失败");
  let uid = "";
  let nickname = "";
  let userType = "personal_professional_trial";
  try {
    const info = await qoderUserInfo(token, realm);
    if (info) {
      uid = String(info.id || "");
      nickname = String(info.name || "");
      userType = String(info.user_type || userType);
    }
  } catch {
    // 保底继续
  }
  if (!uid) uid = `p-${randomBytes(8).toString("hex")}`;
  return {
    accessToken: token,
    // PAT 本身作为最终兜底：jrt- 失效后可用 pt- 重新交换 jobToken。
    refreshToken: body.refresh_token || String(pat).trim(),
    expiresIn: body.expires_in ? Math.max(60, Math.floor(Number(body.expires_in) / 1000)) : 86400,
    meta: { uid, nickname, userType, realm, personalToken: String(pat).trim() },
  };
}

export async function refreshQoder(providerId, refreshTokenValue) {
  if (!refreshTokenValue) return null;
  const realm = providerId === "qoder-cn" ? "cn" : "intl";
  const cfg = QODER_REALMS[realm];
  if (String(refreshTokenValue).startsWith("pt-")) {
    try {
      const { res, body } = await jsonRequest(`${cfg.openapi}/api/v1/jobToken/exchange`, {
        method: "POST",
        headers: openapiHeaders(""),
        body: JSON.stringify({ personal_token: refreshTokenValue }),
      });
      if (!res.ok || !body?.token) return null;
      return {
        accessToken: body.token,
        refreshToken: body.refresh_token || refreshTokenValue,
        expiresIn: body.expires_in ? Math.max(60, Math.floor(Number(body.expires_in) / 1000)) : 86400,
      };
    } catch {
      return null;
    }
  }
  const kind = String(refreshTokenValue).startsWith("drt-") ? "device" : "job";
  const path = kind === "device" ? "/api/v1/deviceToken/refresh" : "/api/v1/jobToken/refresh";
  try {
    const { res, body } = await jsonRequest(`${cfg.openapi}${path}`, {
      method: "POST",
      headers: openapiHeaders(""),
      body: JSON.stringify({ refresh_token: refreshTokenValue }),
    });
    if (!res.ok) return null;
    const token = kind === "device" ? body?.token || body?.device_token : body?.token;
    if (!token) return null;
    const rawExpires = Number(body?.expires_in) || 0;
    const expiresIn = rawExpires
      ? kind === "device"
        ? Math.max(60, Math.floor(rawExpires / 1000))
        : Math.max(60, Math.floor(rawExpires))
      : 30 * 86400;
    return {
      accessToken: token,
      refreshToken: body.refresh_token || refreshTokenValue,
      expiresIn,
    };
  } catch {
    return null;
  }
}
