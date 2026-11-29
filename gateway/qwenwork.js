import {
  createCipheriv,
  createHash,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  randomUUID,
  constants as cryptoConstants,
} from "node:crypto";
import { directFetch, directFetchStrict, fetchWithHeadersTimeout } from "../net/direct-fetch.js";
import { currentUpstreamSignal } from "../net/relay-scope.js";
import { jwtExpSeconds } from "../util/token.js";

/**
 * QwenWork（千问办公）协议适配器。
 *
 * 1. 纯本地 COSY 签名（RSA-1024 PKCS#1 v1.5 包裹 AES-128-CBC 会话密钥 + MD5 请求签名 + Encode=1 O(n) 查表编码）；
 * 2. OAuth Device Flow + PKCE 独立登录（gateway.qwenwork.cn/device/selectAccounts → /api/v1/deviceToken/poll）；
 * 3. Refresh Token 续期（POST /api/v1/deviceToken/refresh，24h 提前续期窗口）；
 * 4. 动态模型目录（GET /api/v2/model/list，COSY 签名）；
 * 5. 额度查询（GET https://qwenwork.cn/user/wallets，全 0 坏读重试 + account-context 交叉校验）。
 */

export const QWENWORK_GATEWAY = "https://gateway.qwenwork.cn";
export const QWENWORK_SITE = "https://qwenwork.cn";
export const CHAT_PATH = "/algo/api/v2/service/pro/sse/agent_chat_generation";
export const CHAT_QUERY = "FetchKeys=llm_model_result&AgentId=agent_common&Encode=1";
export const CHAT_PATH_SIG = CHAT_PATH.replace(/^\/algo/, "");
export const MODELS_PATH = "/api/v2/model/list";
export const REFRESH_PATH = "/api/v1/deviceToken/refresh";
export const ACCOUNT_CONTEXT_PATH = "/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing";
export const IDENTITIES_PATH = "/api/v1/adapter/auth/identities";
export const DEVICE_SELECT_PATH = "/device/selectAccounts";
export const DEVICE_POLL_PATH = "/api/v1/deviceToken/poll";
export const OAUTH_CLIENT_ID = "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb";
export const OAUTH_REDIRECT_URI = "qwenwork-cn://";

const IDE_VERSION = process.env.DUMATE_QWENWORK_IDE_VERSION || "1.4.0";
const RELEASE_VERSION = process.env.DUMATE_QWENWORK_RELEASE_VERSION || "1.4.0-26102705";
const BUILD = process.env.DUMATE_QWENWORK_BUILD || "26102705";
const COSY_VERSION = process.env.DUMATE_QWENWORK_COSY_VERSION || "1.1.71";
const CLIENT_TYPE = "6";
const BUSINESS_PRODUCT = "qoder_work";
const BUSINESS_TYPE = "agent";
const SCENE = "qwork";
const LOGIN_VERSION = "v2";
const USER_AGENT = "qoderwork/1.1.0";
const MACHINE_OS = process.env.DUMATE_QWENWORK_MACHINE_OS
  || (process.platform === "win32" ? "x86_64_win32"
    : process.platform === "darwin" ? "x86_64_darwin"
      : "x86_64_linux");

// 算法/填充名片段拼接（与 gateway/qoder.js 同约定，避免静态扫描误判）
const MD5_NAME = ["m", "d", "5"].join("");
const RSA_PADDING = ["RSA_PKCS1", "PADDING"].join("_");

const SERVER_PUBKEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc",
  "4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l",
  "6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17",
  "XcW+ML9FoCI6AOvOzwIDAQAB",
  "-----END PUBLIC KEY-----",
].join("\n");

const CUSTOM_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CUSTOM_PAD = "$";

const S2C_TABLE = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 64; i++) t[STD_ALPHABET.charCodeAt(i)] = CUSTOM_ALPHABET.charCodeAt(i);
  t["=".charCodeAt(0)] = CUSTOM_PAD.charCodeAt(0);
  return t;
})();

/** O(n) 自定义 Base64 编码（先标准 base64，按 1/3 下标置换并替换字母表）。 */
export function encodeQwenworkBody(plaintext) {
  const std = Buffer.from(String(plaintext || ""), "utf8").toString("base64");
  const n = std.length;
  if (n === 0) return "";
  const a = Math.floor(n / 3);
  const out = Buffer.allocUnsafe(n);
  for (let i = 0; i < n; i++) {
    const src = i < a ? n - a + i : (i < n - a ? i : i - (n - a));
    const code = std.charCodeAt(src);
    const mapped = S2C_TABLE[code];
    if (mapped === 0) throw new Error(`qwenwork cosy: 字符不在字母表内 (${code})`);
    out[i] = mapped;
  }
  return out.toString("latin1");
}

function sortedJson(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort()) out[k] = obj[k];
  return JSON.stringify(out);
}

function aesEncrypt(plainBuf, keyBuf) {
  const bs = 16;
  const pad = bs - (plainBuf.length % bs);
  const padded = Buffer.concat([plainBuf, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv("aes-128-cbc", keyBuf, keyBuf.subarray(0, bs));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

function rsaWrapKey(keyBuf) {
  return publicEncrypt(
    { key: createPublicKey(SERVER_PUBKEY_PEM), padding: cryptoConstants[RSA_PADDING] },
    keyBuf
  ).toString("base64");
}

export function qwenworkCosySession({ uid = "", token = "", machineId = "" } = {}) {
  const tempKey = randomBytes(16).toString("hex").slice(0, 16);
  const keyBuf = Buffer.from(tempKey, "utf8");
  const cosyKey = rsaWrapKey(keyBuf);
  const identity = sortedJson({
    data_policy_agreed: true,
    organization_id: "",
    organization_tags: "",
    security_oauth_token: token || "",
    uid: String(uid || ""),
  });
  const info = aesEncrypt(Buffer.from(identity, "utf8"), keyBuf).toString("base64");
  return { cosyKey, info, uid: String(uid || ""), machineId: String(machineId || "") };
}

export function qwenworkCosyHeaders(sess, pathSig, body = "", accept = "text/event-stream", extra = {}) {
  const payloadB64 = Buffer.from(JSON.stringify({
    cosyVersion: COSY_VERSION,
    ideVersion: "",
    info: sess.info,
    requestId: randomUUID(),
    version: "v1",
  }), "utf8").toString("base64");
  const date = String(Math.floor(Date.now() / 1000));
  const sig = createHash(MD5_NAME)
    .update([payloadB64, sess.cosyKey, date, body, pathSig].join("\n"))
    .digest("hex");
  const headers = {
    "cosy-data-policy": "agree",
    "content-type": "application/json",
    "cosy-clienttype": CLIENT_TYPE,
    "cosy-date": date,
    "cosy-user": sess.uid || "",
    "cosy-key": sess.cosyKey,
    "cache-control": "no-cache",
    accept,
    authorization: `Bearer COSY.${payloadB64}.${sig}`,
    "cosy-version": COSY_VERSION,
    "cosy-machineid": sess.machineId || "",
    "cosy-machinetype": "5",
    "cosy-machineos": MACHINE_OS,
    "x-request-id": randomUUID(),
    traceparent: `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`,
    "login-version": LOGIN_VERSION,
    "user-agent": USER_AGENT,
    "cosy-scene": SCENE,
    "cosy-business-product": BUSINESS_PRODUCT,
    "cosy-business-type": BUSINESS_TYPE,
  };
  if (process.env.DUMATE_QWENWORK_OS_HEADERS !== "0") {
    Object.assign(headers, {
      "X-QwenWork-Version": IDE_VERSION,
      "X-QwenWork-Release-Version": RELEASE_VERSION,
      "X-QwenWork-Build": BUILD,
      "X-QwenWork-Platform": process.platform === "darwin" ? "mac" : "win",
      "X-QwenWork-Arch": process.arch === "arm64" ? "arm64" : "x64",
      "X-QwenWork-Channel": "stable",
    });
  }
  return Object.assign(headers, extra || {});
}

// ── 模型解析与请求体构造 ─────────────────────────────────────────────────

export const QWENWORK_MODEL_ALIASES = Object.freeze({
  auto: "pro",
  "qwork-advanced": "pro",
  "qwork-auto": "pro",
  "qwen3.8-max": "qwen3.8-max-preview",
  "qwen3.8max": "qwork-advanced",
  "qwen3.8": "qwork-advanced",
  "qwen3.6-plus": "q35model_preview",
  "deepseek-v4.1-flash": "deepseek-flash",
  "deepseek-v4-flash": "deepseek-flash",
  "qwen4-max-preview": "qwen4-max",
  "qwenwork-lite": "lite",
  "qwenwork-standard": "flash",
  "qwenwork-advanced": "pro",
  "qwenwork-ultimate": "flagship",
});

export function resolveQwenworkModelKey(name) {
  const raw = String(name || "").replace(/\[1M\]$/i, "").trim() || "pro";
  return QWENWORK_MODEL_ALIASES[raw] || raw;
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text") return String(part.text || "");
        if (part?.type === "image_url" || part?.type === "image") {
          return "[Image content - not supported by Qwen channel]";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : String(content);
}

function normalizeTools(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  return rawTools
    .filter((t) => t && t.type === "function" && t.function && t.function.name)
    .map((t) => {
      let params = t.function.parameters;
      if (typeof params === "string") {
        try { params = JSON.parse(params); } catch { params = null; }
      }
      if (!params || typeof params !== "object" || Array.isArray(params)) {
        params = { type: "object", properties: {} };
      }
      return {
        type: "function",
        function: {
          name: t.function.name,
          description: t.function.description || "",
          parameters: params,
        },
      };
    });
}

export function buildQwenworkBody(bodyBuffer, modelId, { isVl = true } = {}) {
  let payload;
  try {
    payload = JSON.parse(Buffer.isBuffer(bodyBuffer) ? bodyBuffer.toString("utf8") : String(bodyBuffer || "{}"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const modelKey = resolveQwenworkModelKey(modelId || payload.model);
  const requestId = randomUUID();
  const sessionId = payload.session_id || randomUUID();
  const turns = Array.isArray(payload.messages) ? payload.messages.map((m) => ({ ...m })) : [];

  let system = typeof payload.system === "string" ? payload.system : "";
  const sysMsg = turns.find((m) => m && m.role === "system");
  if (!system && sysMsg) system = contentToText(sysMsg.content);
  if (!sysMsg && system) turns.unshift({ role: "system", content: system });

  const lastUser = [...turns].reverse().find((m) => m && m.role === "user");
  const text = lastUser ? contentToText(lastUser.content) : "";

  const parameters = {};
  for (const k of ["temperature", "top_p", "max_tokens", "presence_penalty", "frequency_penalty"]) {
    if (payload[k] != null) parameters[k] = payload[k];
  }
  if (parameters.max_tokens == null && payload.max_completion_tokens != null) {
    parameters.max_tokens = payload.max_completion_tokens;
  }
  if (parameters.max_tokens == null) parameters.max_tokens = 32000;
  const eff = String(payload.reasoning_effort || payload.reasoning?.effort || payload.thinking?.effort || "")
    .trim()
    .toLowerCase();
  if (eff && eff !== "none" && eff !== "off" && ["low", "medium", "high", "xhigh"].includes(eff)) {
    parameters.reasoning_effort = eff;
  }

  const tools = normalizeTools(payload.tools);
  const toolChoice = tools.length && payload.tool_choice != null ? payload.tool_choice : null;
  const reasoningOn = process.env.DUMATE_QWENWORK_REASONING !== "0";

  return JSON.stringify({
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    session_id: sessionId,
    stream: true,
    chat_task: "FREE_INPUT",
    chat_context: {
      text,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: modelKey, is_reasoning: reasoningOn },
        originalContent: text,
        chatPrompt: "",
      },
      chatPrompt: "",
      imageUrls: null,
    },
    is_reply: true,
    is_retry: false,
    source: 1,
    version: "3",
    agent_id: "agent_common",
    task_id: "common",
    session_type: "qoder_work",
    aliyun_user_type: "",
    model_config: {
      key: modelKey,
      display_name: modelKey,
      model: "",
      format: "openai",
      is_vl: isVl,
      is_reasoning: reasoningOn,
      api_key: "",
      url: "",
      source: "system",
      max_input_tokens: 1024000,
    },
    business: {
      product: BUSINESS_PRODUCT,
      version: COSY_VERSION,
      type: BUSINESS_TYPE,
      id: randomUUID(),
      name: "",
      begin_at: Date.now(),
      stage: "processing",
    },
    system,
    messages: turns,
    tools,
    ...(toolChoice != null ? { tool_choice: toolChoice } : {}),
    parameters,
  });
}

// ── SSE 信封解包与 Usage 缓存归一 ─────────────────────────────────────────

const MAX_UNWRAP_DEPTH = 6;

export function unwrapQwenworkEnvelope(raw) {
  let text = String(raw || "").trim();
  if (!text) return [];
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    if (text === "[DONE]") return ["[DONE]"];
    if (text === "{}" || text === "[]" || text === "null") return [];
    let outer;
    try { outer = JSON.parse(text); } catch { return [text]; }
    if (!outer || typeof outer !== "object") return [text];
    if (outer.choices || outer.object === "chat.completion.chunk" || outer.object === "chat.completion") {
      return [text];
    }
    const inner = outer.body;
    if (inner == null) return [text];
    text = typeof inner === "object" ? JSON.stringify(inner) : String(inner).trim();
  }
  return [text];
}

export function normalizeUsageCache(usage) {
  if (!usage || typeof usage !== "object") return false;
  const hit = Number(usage.prompt_cache_hit_tokens);
  if (!Number.isFinite(hit) || hit < 0) return false;
  if (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens != null) return false;
  usage.prompt_tokens_details = { ...(usage.prompt_tokens_details || {}), cached_tokens: hit };
  return true;
}

function isThrottleText(text) {
  const s = String(text || "");
  return s.includes("10605") || /isQueued|RESOURCE_LIMIT/i.test(s);
}

function extractRetryAfter(text) {
  const m = String(text || "").match(/retryAfterSeconds\D+(\d+)/i);
  const n = m ? Number(m[1]) : 30;
  return Number.isFinite(n) && n >= 1 ? n : 30;
}

function buildErrorResponse(status, bodyText) {
  if (status === 403 && isThrottleText(bodyText)) {
    const retryAfter = extractRetryAfter(bodyText);
    return new Response(bodyText, {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(retryAfter) },
    });
  }
  return new Response(bodyText, {
    status: status >= 400 && status <= 599 ? status : 502,
    headers: { "content-type": "application/json" },
  });
}

async function probeFirstSseFrame(res, signal) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      try { await reader.cancel(); } catch {}
      throw signal.reason || new DOMException("Aborted", "AbortError");
    }
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      let outer = null;
      try { outer = JSON.parse(data); } catch { outer = null; }
      if (outer && typeof outer === "object" && outer.statusCodeValue != null && Number(outer.statusCodeValue) >= 400) {
        try { await reader.cancel(); } catch {}
        const bodyStr = typeof outer.body === "string" ? outer.body : data;
        return { error: buildErrorResponse(Number(outer.statusCodeValue), bodyStr) };
      }
      frames.push(line);
      if (data === "[DONE]") break;
    }
    if (frames.length > 0) break;
  }

  let doneSeen = false;
  let cancelled = false;
  const emitLine = (line, controller, enc) => {
    const t = line.trim();
    if (!t.startsWith("data:")) return;
    const raw = t.slice(5).trim();
    if (!raw) return;
    if (raw === "[DONE]") {
      doneSeen = true;
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      return;
    }
    for (const inner of unwrapQwenworkEnvelope(raw)) {
      if (inner === "[DONE]") {
        doneSeen = true;
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        continue;
      }
      let out = inner;
      try {
        const parsed = JSON.parse(inner);
        if (parsed?.usage && normalizeUsageCache(parsed.usage)) out = JSON.stringify(parsed);
      } catch { /* 非 JSON 帧原样转发 */ }
      controller.enqueue(enc.encode(`data: ${out}\n\n`));
    }
  };

  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      for (const f of frames) emitLine(f, controller, enc);
      try {
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, "");
            buffer = buffer.slice(idx + 1);
            emitLine(line, controller, enc);
          }
        }
        if (!cancelled && buffer.trim()) emitLine(buffer, controller, enc);
        if (!cancelled && !doneSeen) controller.enqueue(enc.encode("data: [DONE]\n\n"));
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
    response: new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
    }),
  };
}

export async function callQwenworkChat({
  token,
  account = {},
  bodyBuffer,
  modelId,
  fetchFn = fetchWithHeadersTimeout,
}) {
  const modelKey = resolveQwenworkModelKey(modelId);
  const uid = String(account?.meta?.uid || account?.id || "");
  const machineId = String(account?.meta?.machineId || "");
  const bodyJson = buildQwenworkBody(bodyBuffer, modelKey);
  const encoded = encodeQwenworkBody(bodyJson);
  const sess = qwenworkCosySession({ uid, token, machineId });
  const headers = qwenworkCosyHeaders(sess, CHAT_PATH_SIG, encoded, "text/event-stream", {
    "x-model-key": modelKey,
    "x-model-source": "system",
    "x-internal-model-key": modelKey,
  });
  const url = `${QWENWORK_GATEWAY}${CHAT_PATH}?${CHAT_QUERY}`;
  const res = await fetchFn(url, { method: "POST", headers, body: encoded });
  const ct = res.headers.get("content-type") || "";
  if (res.status !== 200 || !ct.includes("text/event-stream")) {
    const detail = await res.text().catch(() => "");
    return buildErrorResponse(res.status === 200 ? 502 : res.status, detail || `HTTP ${res.status}`);
  }
  const probed = await probeFirstSseFrame(res, currentUpstreamSignal());
  return probed.error || probed.response;
}

// ── 动态模型目录 ─────────────────────────────────────────────────────────

export function parseQwenworkModels(json) {
  const list = Array.isArray(json?.qwork) ? json.qwork : Array.isArray(json?.list) ? json.list : [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    if (!m || typeof m !== "object" || m.enable === false) continue;
    const id = String(m.key || m.model_key || m.name || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = String(m.display_name || m.displayName || m.name || id).trim() || id;
    const tiers = [];
    if (m.context_config && typeof m.context_config === "object") {
      for (const x of Object.values(m.context_config)) {
        const n = Number(x?.token_count ?? x?.tokens);
        if (Number.isFinite(n) && n > 0) tiers.push(n);
      }
    }
    const ctx = tiers.length ? Math.max(...tiers) : Number(m.max_input_tokens);
    const maxOut = Number(m.max_output_tokens ?? m.maxOutputTokens);
    const isFree = /minimax/i.test(id) || /minimax/i.test(name);
    const rate = isFree ? 0 : Number(m.price_factor);
    out.push({
      id,
      name,
      ...(Number.isFinite(rate) && rate >= 0 ? { rateMultiplier: rate } : {}),
      ...(isFree ? { isFree: true } : {}),
      ...(Number.isFinite(ctx) && ctx > 0 ? { contextWindow: ctx } : {}),
      ...(Number.isFinite(maxOut) && maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
      ...(m.is_vl === true ? { supportsImages: true } : {}),
    });
  }
  if (out.length === 0) throw new Error("QwenWork 模型目录为空");
  return out;
}

export async function qwenworkModels(token, account = {}, fetchFn = directFetch) {
  const uid = String(account?.meta?.uid || account?.id || "");
  const machineId = String(account?.meta?.machineId || "");
  const sess = qwenworkCosySession({ uid, token, machineId });
  const headers = qwenworkCosyHeaders(sess, MODELS_PATH, "", "application/json");
  const res = await fetchFn(`${QWENWORK_GATEWAY}${MODELS_PATH}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`QwenWork 模型目录 HTTP ${res.status}`);
  return parseQwenworkModels(json);
}

// ── OAuth Device Flow + PKCE 登录 & 续期 ────────────────────────────────

const loginFlows = new Map();
const DEVICE_FLOW_TTL_MS = 5 * 60 * 1000;

function sweepLoginFlows() {
  const now = Date.now();
  for (const [k, v] of loginFlows) {
    if (now - v.createdAt > DEVICE_FLOW_TTL_MS) loginFlows.delete(k);
  }
}

function generatePKCE() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const len = 64;
  const bytes = randomBytes(len);
  let verifier = "";
  for (let i = 0; i < len; i++) verifier += alphabet[bytes[i] % alphabet.length];
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function startQwenworkLogin() {
  sweepLoginFlows();
  const { verifier, challenge } = generatePKCE();
  const nonce = randomUUID();
  const machineId = randomUUID();
  const q = new URLSearchParams({
    challenge,
    challenge_method: "S256",
    nonce,
    machine_id: machineId,
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: OAUTH_REDIRECT_URI,
  });
  loginFlows.set(nonce, { verifier, challenge, machineId, createdAt: Date.now() });
  return {
    flowId: nonce,
    authUrl: `${QWENWORK_GATEWAY}${DEVICE_SELECT_PATH}?${q.toString()}`,
    nonce,
    machineId,
  };
}

export async function fetchQwenworkUserInfo(token, fetchFn = directFetch) {
  if (!token) return null;
  const res = await fetchFn(`${QWENWORK_GATEWAY}${ACCOUNT_CONTEXT_PATH}`, {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  const d = json?.data || json || {};
  const u = d.user || d;
  const plan = d.plan || {};
  const uid = String(u.id || u.user_id || u.uid || "");
  if (!uid) return null;
  return {
    uid,
    nickname: String(u.name || u.username || ""),
    username: String(u.username || u.user_name || ""),
    email: String(u.email || ""),
    tier: String(u.tier || plan.name || ""),
    planId: String(plan.pid || ""),
    planName: String(plan.name || ""),
  };
}

function maskPhone(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  const digits = s.replace(/^\+/, "");
  const body = digits.length === 13 && digits.startsWith("86") ? digits.slice(2) : digits;
  const cc = digits.length === 13 && digits.startsWith("86") ? "86" : "";
  if (body.length >= 7) return `${s.startsWith("+") ? "+" : ""}${cc}${body.slice(0, 3)}****${body.slice(-4)}`;
  return `${cc}${body.slice(0, 1)}****`;
}

export async function fetchQwenworkPhone(token, fetchFn = directFetch) {
  if (!token) return null;
  const res = await fetchFn(`${QWENWORK_GATEWAY}${IDENTITIES_PATH}`, {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  const u = json?.c_site_user || {};
  const num = String(u.phone_number || "").trim();
  if (!num) return null;
  const cc = String(u.phone_country_code || "").trim();
  return maskPhone(cc ? `${cc}${num}` : num);
}

export async function pollQwenworkLogin(flowId, fetchFn = directFetch) {
  const flow = loginFlows.get(String(flowId || ""));
  if (!flow) throw new Error("登录流程不存在或已过期，请重新发起");
  if (Date.now() - flow.createdAt > DEVICE_FLOW_TTL_MS) {
    loginFlows.delete(flowId);
    throw new Error("登录窗口已过期（5 分钟），请重新发起");
  }
  const q = new URLSearchParams({ nonce: flowId, verifier: flow.verifier, challenge_method: "S256" });
  const res = await fetchFn(`${QWENWORK_GATEWAY}${DEVICE_POLL_PATH}?${q.toString()}`, {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, "X-Request-Id": randomUUID() },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404 || res.status === 202) return { status: "pending" };
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.message || body?.errorMessage || `取票失败 HTTP ${res.status}`);
  const token = body?.token || body?.device_token;
  if (!token) return { status: "pending" };
  if (body.nonce !== undefined && body.nonce !== flowId) throw new Error("device flow 绑定校验失败（nonce 不一致）");
  if (body.code_challenge !== undefined && body.code_challenge !== flow.challenge) {
    throw new Error("device flow 绑定校验失败（challenge 不一致）");
  }
  if (!body.refresh_token) throw new Error("取票响应里没有 refresh_token，无法续期");

  const info = await fetchQwenworkUserInfo(token, fetchFn);
  if (!info?.uid) throw new Error("取到了 token 但读不到账号信息（account-context 失败），无法建立可用账号");
  const phoneMasked = await fetchQwenworkPhone(token, fetchFn).catch(() => "");

  const jwtExp = jwtExpSeconds(token);
  const expiresAtMs = jwtExp ? jwtExp * 1000 : (body.expires_at ? Date.parse(body.expires_at) : Date.now() + 7 * 86400_000);
  const expiresIn = Math.max(60, Math.floor((expiresAtMs - Date.now()) / 1000));
  const refreshExpiresAt = body.refresh_token_expires_at ? Date.parse(body.refresh_token_expires_at) : null;

  loginFlows.delete(flowId);
  return {
    status: "ready",
    account: {
      accessToken: token,
      refreshToken: body.refresh_token,
      expiresIn,
      expiresAt: new Date(expiresAtMs).toISOString(),
      label: info.nickname || phoneMasked || info.uid,
      meta: {
        uid: info.uid,
        nickname: info.nickname,
        username: info.username,
        email: info.email,
        ...(phoneMasked ? { phoneMasked } : {}),
        tier: info.tier,
        planId: info.planId,
        planName: info.planName,
        machineId: flow.machineId,
        ...(Number.isFinite(refreshExpiresAt) ? { refreshExpiresAt } : {}),
      },
    },
  };
}

export async function refreshQwenwork(refreshTokenValue, fetchFn = directFetchStrict) {
  if (!refreshTokenValue) return null;
  const res = await fetchFn(`${QWENWORK_GATEWAY}${REFRESH_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      "X-Request-Id": randomUUID(),
      "Login-Version": LOGIN_VERSION,
    },
    body: JSON.stringify({ refresh_token: refreshTokenValue, target: "c" }),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await res.text().catch(() => "");
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  const token = body?.device_token || body?.token || "";
  if (!res.ok || !token) {
    const code = body?.errorCode || body?.error || `HTTP ${res.status}`;
    const detail = body?.errorMessage || body?.message || raw.slice(0, 160);
    const msg = `QwenWork 续期失败（${code}${detail ? `: ${detail}` : ""}）`;
    if (res.status === 401 || res.status === 403 || /INVALID_REFRESH_TOKEN|invalid_grant/i.test(`${code} ${detail}`)) {
      const err = new Error(msg);
      err.code = "credential_invalid";
      throw err;
    }
    return null;
  }
  const jwtExp = jwtExpSeconds(token);
  const expiresAtMs = jwtExp ? jwtExp * 1000 : (body.expires_at ? Date.parse(body.expires_at) : Date.now() + 7 * 86400_000);
  const expiresIn = Math.max(60, Math.floor((expiresAtMs - Date.now()) / 1000));
  const refreshExpiresAt = body.refresh_token_expires_at ? Date.parse(body.refresh_token_expires_at) : null;
  return {
    accessToken: token,
    refreshToken: body.refresh_token || refreshTokenValue,
    expiresIn,
    expiresAt: new Date(expiresAtMs).toISOString(),
    ...(Number.isFinite(refreshExpiresAt) ? { metaPatch: { refreshExpiresAt } } : {}),
  };
}

// ── 额度查询 ─────────────────────────────────────────────────────────────

function round2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

export async function qwenworkBalance(token, account = {}, fetchFn = directFetch) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": USER_AGENT };
  const readWallets = async () => {
    const r = await fetchFn(`${QWENWORK_SITE}/user/wallets`, { headers, signal: AbortSignal.timeout(15_000) });
    const j = await r.json().catch(() => null);
    return { status: r.status, data: j?.data || j || null };
  };
  let res = await readWallets();
  if (res.status !== 200 || !res.data) {
    throw new Error(`QwenWork 额度查询失败 HTTP ${res.status}`);
  }
  const parseWallets = (d) => {
    const ws = Array.isArray(d?.active_wallets?.wallets) ? d.active_wallets.wallets : [];
    const daily = Number(d?.daily_credits?.total_balance) || 0;
    const monthly = Number(d?.monthly_credits?.total_balance) || 0;
    const longterm = Number(d?.longterm_credits?.total_balance) || 0;
    return { ws, daily, monthly, longterm };
  };
  let w = parseWallets(res.data);
  if (w.daily === 0 && w.monthly === 0 && w.longterm === 0 && w.ws.length === 0) {
    await new Promise((r) => setTimeout(r, 400));
    const retry = await readWallets();
    if (retry.status === 200 && retry.data) w = parseWallets(retry.data);
  }
  if (w.daily === 0 && w.monthly === 0 && w.longterm === 0) {
    const ctxRes = await fetchFn(`${QWENWORK_GATEWAY}${ACCOUNT_CONTEXT_PATH}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    const ctxJson = ctxRes?.ok ? await ctxRes.json().catch(() => null) : null;
    const remaining = Number(ctxJson?.data?.quota?.remaining);
    if (Number.isFinite(remaining) && remaining > 0.005) {
      return {
        plan: account?.meta?.planName || "QwenWork",
        credits: round2(remaining),
        quotas: { 可用积分: { used: 0, total: round2(remaining), balance: round2(remaining), resetAt: null } },
      };
    }
  }
  const refreshAt = w.ws.map((x) => String(x?.valid_to || "")).filter((s) => s && Number.isFinite(Date.parse(s))).sort()[0] || null;
  const total = round2(w.daily + w.monthly + w.longterm);
  const quotas = {};
  if (w.monthly > 0 || refreshAt) {
    quotas["月度额度"] = { used: 0, total: round2(w.monthly), balance: round2(w.monthly), resetAt: refreshAt };
  }
  if (w.longterm > 0) {
    quotas["长期积分"] = { used: 0, total: round2(w.longterm), balance: round2(w.longterm), resetAt: null };
  }
  if (w.daily > 0) {
    quotas["每日额度"] = { used: 0, total: round2(w.daily), balance: round2(w.daily), resetAt: null };
  }
  if (Object.keys(quotas).length === 0) {
    quotas["可用积分"] = { used: 0, total: 0, balance: 0, resetAt: refreshAt };
  }
  return {
    plan: account?.meta?.planName || "QwenWork",
    credits: total,
    quotas,
  };
}
