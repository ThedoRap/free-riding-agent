import { createHash, randomBytes, randomUUID } from "node:crypto";
import { directFetch, fetchWithHeadersTimeout } from "../net/direct-fetch.js";
import { logWarn } from "./logbuf.js";

/**
 * Trae SOLO 上游（逆向自 上游）。
 * - 聊天：POST /api/agent/v3/llm_utils_chat，SOLO 自定义 SSE；
 * - OAuth：登录回调里带 refreshToken / userJwt，ExchangeToken 换 access token；
 * - 签到：POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/{status,claim}。
 */

// 上游的 work 通道使用 api5-normal.mchost.guru；实测它同时支持
// get_detail_param 与 llm_utils_chat，且域名解析比旧的 agent 域名稳定。
// 旧域名保留为网络失败时的回退；TRAE_AGENT_HOST 可强制指定。
const AGENT_HOSTS = [
  process.env.TRAE_AGENT_HOST,
  "https://api5-normal.mchost.guru",
  "https://trae-api-cn.mchost.guru",
].filter(Boolean);

// 国际版 agent 主机。实测 `core-normal.trae.ai` 对未鉴权请求返回的
// 401 报文与 CN 完全一致（`{"code":1001,...}`），说明协议与 CN 同构。
const AGENT_HOSTS_INTL = [
  process.env.TRAE_AGENT_HOST_INTL,
  "https://core-normal.trae.ai",
].filter(Boolean);

/**
 * 区域端点表（2026-11，取自国际版客户端 product.json 的
 * `bootConfig.<能力>.trae.normal`，并实测 agent 主机可达）。
 *
 * | 能力 | CN | 国际 |
 * |---|---|---|
 * | account    | api.trae.cn          | grow-normal.trae.ai    |
 * | iCube      | api.trae.com.cn      | icube-normal.trae.ai   |
 * | agent      | trae-api-cn.mchost.guru | core-normal.trae.ai |
 * | consoleHost| www.trae.cn          | www.trae.ai            |
 *
 * 关键：**consoleHost 必须按区域分家**。它是浏览器打开授权页的域
 * （`${consoleHost}/authorization`），拿 CN 域给国际账号登录，用户会在
 * 错的账号体系上授权、走完也不回调。
 */
export const TRAE_REGIONS = {
  cn: {
    agentHosts: [...new Set(AGENT_HOSTS)],
    ugHost: "https://api.trae.cn",
    oauthHost: "https://api.trae.com.cn",
    consoleHost: "https://www.trae.cn",
    packageType: "stable_cn",
    // CN 两条产品线都是这个主机；api5 为实测更稳的第一跳
  },
  intl: {
    agentHosts: [...new Set(AGENT_HOSTS_INTL)],
    ugHost: "https://grow-normal.trae.ai",
    oauthHost: "https://icube-normal.trae.ai",
    consoleHost: "https://www.trae.ai",
    packageType: "stable_intl",
  },
};

/**
 * 由 provider id 判断区域。
 * `trae` / `trae-cn` → cn；`trae-intl` / `trae-global` → intl。
 */
export function traeRegionOf(providerId) {
  return /intl|global/i.test(String(providerId || "")) ? "intl" : "cn";
}

/**
 * 非 SOLO（IDE）谱系的 ClientID：`ono9krqynydwx5`。
 *
 * 参考实现 `_ref-agent2providers/.../trae/oauth.rs`：
 *   `SOLO_CLIENT_ID = "en1oxy7wnw8j9n"`、`IDE_CLIENT_ID = "ono9krqynydwx5"`，
 *   `client_id_for(variant)` 只在 `"solo" | "solo-intl"` 返回 SOLO，其余
 *   （`"cn"` / `"intl"` / 未知值兜到 DEFAULT_VARIANT=solo 之外的值）返回 IDE。
 * 所以「按 variant 推」的国际版默认值是 IDE 这把；本仓 provider 没有 variant
 * 字段，按区域取：国内沿用 SOLO（本仓授权页 auth_from=solo），国际回退 IDE（审查 P2-6）。
 * 只在账号**没有** meta.authClientId（存量迁移 / 手工粘贴）时用到。
 */
export const TRAE_IDE_CLIENT_ID = "ono9krqynydwx5";

/** 该区域的兜底 ClientID（没有 authClientId 时用）。 */
export function traeFallbackClientId(providerId = "trae") {
  return traeRegionOf(providerId) === "intl" ? TRAE_IDE_CLIENT_ID : TRAE.clientId;
}

/** 取某区域的端点集合（默认 CN，保持既有调用方行为不变）。 */
export function traeRegionConfig(providerId = "trae") {
  return TRAE_REGIONS[traeRegionOf(providerId)] || TRAE_REGIONS.cn;
}

export const TRAE = {
  agentHost: AGENT_HOSTS[0],
  agentHosts: [...new Set(AGENT_HOSTS)],
  ugHost: "https://api.trae.cn",
  oauthHost: "https://api.trae.com.cn",
  consoleHost: "https://www.trae.cn",
  // SOLO 谱系的 ClientID（本仓国内授权页自始至终用这一把，见 buildTraeLoginUrl：
  // auth_from=solo）。参考实现里它对应 variant=solo / solo-intl
  // （_ref-agent2providers/.../trae/oauth.rs::client_id_for）。
  clientId: "en1oxy7wnw8j9n",
  appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
  // 版本码决定 get_detail_param 返回哪张模型表：20260811 拿到的是旧表（无 glm-5.3），
  // 且「表里没有的模型」回的不是 404，而是 HTTP 200 + 流内 4001。头与目录必须同版本。
  ideVersion: "0.1.61",
  ideVersionCode: "20260820",
  deviceBrand: "83DG",
  osVersion: "Windows 11 Pro",
  deviceType: "windows",
  function: "solo_work_lite",
  // 上游请求体必填项（见 applyTraeIdentity）：省略 prompt_max_tokens 会直接 4001
  packageType: "stable_cn",
  chatPath: "/api/agent/v3/llm_utils_chat",
  exchangePath: "/cloudide/api/v3/trae/oauth/ExchangeToken",
  userInfoPath: "/cloudide/api/v3/trae/GetUserInfo",
  checkinStatusPath: "/trae/api/v2/ug/checkin_credits/status",
  checkinClaimPath: "/trae/api/v2/ug/checkin_credits/claim",
  entUsagePath: "/trae/api/v2/pay/ide_user_ent_usage",
  payStatusPath: "/trae/api/v1/pay/ide_user_pay_status",
};

/**
 * 签到/积分专用的设备号：每轮新生成 16 位随机数字串，并在
 * status → claim → 回查 三发之间保持不变。
 *
 * 为什么不能用登录那套 hex32 设备号：实测拿它去打签到必败 9074；
 * 空值回 9004；**复用上一轮的号**会被风控记为可疑画像。每轮一新且同轮一致。
 */
export function newCheckinDeviceId() {
  let out = "";
  const bytes = randomBytes(16);
  for (let i = 0; i < 16; i++) out += String(bytes[i] % 10);
  return out;
}

/**
 * 签到/积分链路的请求头（`ug` 族）。
 *
 * 与对话链路的 SOLO 头**不是同一套画像**：这里用 VSCode 插件进程的 UA、
 * 带 Package-Type / Sec-Fetch-*，而**不带** X-Uid / X-Machine-Id /
 * X-Cloudide-Token / X-Ide-Token。把 SOLO 头照搬过来不会报参数错，
 * 而是 401 code=1001（"we are not able to authenticate you"）—— 谱系不匹配时
 * 上游就是这么回。
 */
export function ugHeaders(token, meta = {}, deviceId = null) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "VSCode 1.107.1 (TRAE SOLO CN)",
    Authorization: jwtHeader(token),
    "X-User-Region": "CN",
    "Accept-Language": "zh-CN",
    "Package-Type": "stable_cn",
    "X-Lgw-Req-Sdk-Type": "3",
    "X-Market-Client-Id": "VSCode 1.107.1",
    "X-Device-Brand": TRAE.deviceBrand,
    "X-Device-Type": TRAE.deviceType,
    "X-OS-Version": TRAE.osVersion,
    "App-Version": TRAE.ideVersion,
    "X-Request-Id": randomUUID(),
    "X-TT-Trace-Id": randomUUID(),
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Site": "none",
  };
  const device = String(deviceId || meta.checkinDeviceId || "").trim();
  if (device) headers["X-Device-Id"] = device;
  return headers;
}

function jwtHeader(token) {
  return `Cloud-IDE-JWT ${token}`;
}

export function traeHeaders(token, meta = {}, { stream = true } = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
    "User-Agent": `Trae/${TRAE.ideVersion}`,
    Authorization: jwtHeader(token),
    "X-Cloudide-Token": token,
    "X-Ide-Token": token,
    "X-App-Id": TRAE.appId,
    "X-App-Version": "default",
    "X-Ide-Version": TRAE.ideVersion,
    "X-Ide-Version-Code": TRAE.ideVersionCode,
    "X-App-Version-Code": TRAE.ideVersionCode,
    "X-Ide-Version-Type": "stable",
    "X-Device-Type": TRAE.deviceType,
    "X-OS-Version": TRAE.osVersion,
    "X-Device-Brand": TRAE.deviceBrand,
    "Request-Traffic-Type": "prod",
  };
  if (meta.uid) headers["X-Uid"] = String(meta.uid);
  if (meta.machineId) headers["X-Machine-Id"] = String(meta.machineId);
  if (meta.deviceId) headers["X-Device-Id"] = String(meta.deviceId);
  return headers;
}

function normalizeTools(obj) {
  const raw = obj.tools;
  if (!Array.isArray(raw) || raw.length === 0) return;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || !item.function || typeof item.function !== "object") continue;
    const fn = { ...item.function };
    if (fn.parameters && typeof fn.parameters === "object") fn.parameters = JSON.stringify(fn.parameters);
    out.push({ ...item, function: fn });
  }
  if (out.length === 0) delete obj.tools;
  else obj.tools = out;
}

function normalizeToolChoice(obj) {
  const tc = obj.tool_choice;
  if (tc === undefined) return;
  if (typeof tc === "string") {
    if (tc.toLowerCase() === "none") {
      delete obj.tool_choice;
      delete obj.tools;
      delete obj.functions;
    }
    return;
  }
  if (tc && typeof tc === "object") {
    const type = String(tc.type || "").toLowerCase();
    if (type === "none") {
      delete obj.tool_choice;
      delete obj.tools;
      delete obj.functions;
    } else if (type === "auto" || type === "required") {
      obj.tool_choice = type;
    } else if (type === "function") {
      const name = tc.function?.name || tc.name;
      obj.tool_choice = name ? String(name) : "auto";
    } else {
      delete obj.tool_choice;
    }
  } else {
    delete obj.tool_choice;
  }
}

/**
 * Trae 上游请求体构造。
 *
 * ── Prompt cache 命中的真正机制（2026-11 参考开源实现后修正）───────
 * 之前试过给消息打 `cache_control:{type:"ephemeral"}`（Anthropic 那套），
 * 实测 cache_read/cache_creation 恒 0 —— 方向是错的。
 *
 * 真正起作用的是一组**稳定的会话标识**：上游靠
 *   conversation_id / session_id / project_id
 * 判断"这两次请求是不是同一段对话"，从而做路由亲和与提示词缓存。
 * 我们的网关此前一个都没发，上游只能当成每次都是全新对话，自然不可能命中。
 *
 * 上游实测 （NextAgentX/qoder-trae-workbuddy-switch，MIT 之外的自研许可，
 * 仅借鉴协议字段与派生思路）的做法：
 *   · 从客户端请求里取"对话稳定标识"：prompt_cache_key >
 *     metadata.session_id > 内容指纹(system+首条user) > user
 *   · 用它 + uid 做 SHA256 派生 uuid v4，分别加 salt "conv:"/"sess:"/"proj:"
 *   · 同一对话的多次请求（含多轮追加历史）派生出**完全相同**的 ID
 *   · uid 必须混进哈希：两个账号发同样内容时若 ID 相同，是典型风控特征
 *
 * 另外 `prompt_max_tokens` 是**必填**（实测省略直接 4001），固定 168000；
 * 填 1M 也会 4001。该字段不钳制实际上下文，1M 窗口由上游内部决策。
 *
 * @param {Buffer} bodyBuffer 客户端原始请求体
 * @param {string} modelId    上游模型 id
 * @param {object} [identity] { uid, deviceId, machineId } —— 缺失时用 meta/随机兜底
 */
export function prepareTraeBody(bodyBuffer, modelId, identity = {}) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  body.stream = true;
  body.function = TRAE.function;
  body.config_name = modelId;
  body.model = modelId;
  // 稳定会话标识（缓存命中的前提）
  applyTraeIdentity(body, identity);
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!message || typeof message !== "object") continue;
      if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
        const kept = [];
        for (const call of message.tool_calls) {
          if (!call || typeof call !== "object" || !call.function) continue;
          const next = { ...call, function_call: call.function };
          delete next.function;
          if (!next.function_call?.name) continue;
          kept.push(next);
        }
        if (kept.length) message.tool_calls = kept;
        else delete message.tool_calls;
      }
      if (message.content == null) continue;
      if (typeof message.content === "string") {
        message.content = [{ type: "text", text: message.content }];
      }
    }
  }
  normalizeToolChoice(body);
  normalizeTools(body);
  return body;
}

/**
 * 把一批**稳定**的会话标识写进上游请求体（prompt cache 命中的前提）。
 *
 * ── 为什么必须稳定 ──────────────────────────────────────────
 * 上游用 conversation_id / session_id / project_id 做路由亲和与提示词缓存。
 * 每次请求换一套随机 UUID，上游就认为"全新对话"，缓存永远不命中
 * （这正是我们此前 cache_read 恒 0 的真正原因）。
 *
 * ── 派生规则（借用上游的思路，非逐字移植）──────────────────
 *   source = prompt_cache_key | metadata.session_id | 内容指纹 | user
 *   id     = uuidV4(SHA256(salt + "|" + source + "|uid:" + uid)[0..16])
 * 同一对话多轮请求的消息前缀只增不改，所以内容指纹稳定 → ID 稳定。
 * uid 混进哈希，避免两个账号发同样内容时撞成同一个会话号。
 *
 * @param {object} body     上游请求体（就地修改）
 * @param {object} identity { uid, deviceId, machineId }
 */
function applyTraeIdentity(body, identity = {}) {
  const region = traeRegionConfig(identity.providerId);
  const uid = String(identity.uid || "").trim();
  const deviceId = String(identity.deviceId || "").trim();
  const machineId = String(identity.machineId || "").trim();

  // 1) 取「对话稳定标识」原文
  const source = traeConversationSource(body);
  const derive = (salt) =>
    source ? stableTraeId(`${salt}|${source}|uid:${uid || "-"}`) : randomUUID();

  // 2) 会话三 ID + workspace
  body.conversation_id = derive("conv:");
  body.session_id = derive("sess:");
  body.project_id = derive("proj:");
  if (uid) body.user_id = uid;
  if (deviceId) body.device_id = deviceId;
  if (machineId) body.machine_id = machineId;
  body.workspace_id = "e04cdd";

  // 3) 上游必填项。实测：省略 → 4001；填 1M → 4001；168000 才 200。
  //    它不钳制实际上下文（180k prompt 也照样过），1M 窗口由上游内部决定。
  body.prompt_max_tokens = 168_000;
  if (body.mode == null) body.mode = "FunctionCall";
  if (body.ide_version == null) body.ide_version = TRAE.ideVersion;
  if (body.ide_version_code == null) body.ide_version_code = TRAE.ideVersionCode;
  if (body.app_id == null) body.app_id = TRAE.appId;
  if (body.package_type == null) body.package_type = region.packageType;
}

/**
 * 从请求体里提取「对话稳定标识」原文。
 * 优先级与理由见调用处注释；都取不到返回 null（调用方退回随机 UUID）。
 */
function traeConversationSource(body) {
  const object = body && typeof body === "object" ? body : {};

  // 1) 客户端自带的缓存键
  const cacheKey = typeof object.prompt_cache_key === "string" ? object.prompt_cache_key.trim() : "";
  if (cacheKey) return `cache_key:${cacheKey}`;

  // 2) 客户端把会话号放在 metadata.session_id
  const metaSid =
    object.metadata && typeof object.metadata === "object" && typeof object.metadata.session_id === "string"
      ? object.metadata.session_id.trim()
      : "";
  if (metaSid) return `metadata:${metaSid}`;

  // 3) 内容指纹：system + 首条 user。多轮对话里这两段不变，所以稳定。
  const messages = Array.isArray(object.messages) ? object.messages : [];
  const textOf = (m) => {
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((b) => (b && typeof b === "object" && typeof b.text === "string" ? b.text : ""))
        .join("");
    }
    return "";
  };
  const system = messages.find((m) => m && m.role === "system");
  const firstUser = messages.find((m) => m && m.role === "user");
  const fingerprint = `${textOf(system)}\u0000${textOf(firstUser)}`;
  if (fingerprint.replace(/\u0000/g, "").trim()) return `fp:${fingerprint}`;

  // 4) 兜底：客户端传的终端用户标识
  const user = typeof object.user === "string" ? object.user.trim() : "";
  if (user) return `user:${user}`;

  return null;
}

/** SHA256(salt|source) 前 16 字节 → UUID v4 形态字符串。 */
function stableTraeId(source) {
  const digest = createHash("sha256").update(source, "utf8").digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // 版本位 → v4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // 变体位 → RFC 4122
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 曾经走错的方向（记录在此，避免重复试错）
 *
 * 第一版以为是 Anthropic 那套 `cache_control`：逆向 ai_agent.dll 看到
 * `cache_control` 出现在 LLMClientMessageBlockContent / AnthropicTool（请求侧），
 * 就给消息块打了 `cache_control: {type:"ephemeral"}` 断点。
 *
 * 实测（glm-5.3，同一 3014-token 前缀连发 4 次）：
 *   1 无CC  prompt=3014  cache_create=0  cache_read=0  cluster=normal_context
 *   2 无CC  prompt=3014  cache_create=0  cache_read=0  cluster=normal_context
 *   3 有CC  prompt=3014  cache_create=0  cache_read=0  cluster=normal_context
 *   4 有CC  prompt=3014  cache_create=0  cache_read=0  cluster=normal_context
 *
 * 两个计数恒 0，与不加完全一致 —— 上游接受该字段但不据此建缓存。
 * 真正起作用的不是 cache_control，而是 applyTraeIdentity() 里那组
 * **稳定的会话标识**（conversation_id / session_id / project_id）。
 */

function openAiChunk(id, model, delta, finishReason = undefined, usage = undefined) {
  const chunk = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta }],
  };
  if (finishReason) chunk.choices[0].finish_reason = finishReason;
  else chunk.choices[0].finish_reason = null;
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function mergeToolCalls(acc, raw) {
  if (raw == null) return;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const call of list) {
    if (!call || typeof call !== "object") continue;
    const index = Number(call.index) || 0;
    if (!acc.has(index)) acc.set(index, { index, id: call.id, type: call.type || "function", function: { name: "", arguments: "" } });
    const target = acc.get(index);
    if (call.id) target.id = call.id;
    const fn = call.function || call.function_call || {};
    if (fn.name) target.function.name = fn.name;
    if (typeof fn.arguments === "string") target.function.arguments += fn.arguments;
  }
}

function buildToolCallDeltas(acc) {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call]) => ({
      index,
      id: call.id || `call_${index}`,
      type: "function",
      function: { name: call.function.name, arguments: call.function.arguments },
    }));
}

/**
 * 把 SOLO SSE 转成 OpenAI SSE。
 *
 * `diag` 是可选的可变诊断对象：上游发来 error 事件时写入 { code, message }，
 * 由 wrapTraeResponse 挂到返回的 Response 上，调用方据此把这次请求记成
 * `trae_upstream_error`，而不是静默 200（否则客户端把错误文案当模型输出，
 * 运维侧也看不出失败）。
 */
export function traeSseToOpenAI(upstreamBody, modelId, diag = null) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-${randomBytes(8).toString("hex")}`;
  let buffer = "";
  let eventName = "";
  let dataLines = [];
  let contentSent = false;
  let reasoningSent = false;
  const toolAcc = new Map();

  const emit = (controller, type, payloadRaw) => {
    let payload;
    try {
      payload = JSON.parse(payloadRaw);
    } catch {
      return;
    }
    const typeName = type.trim();
    if (typeName === "output") {
      const delta = {};
      if (payload.response) {
        delta.content = String(payload.response);
        contentSent = true;
      }
      if (payload.reasoning_content) {
        delta.reasoning_content = String(payload.reasoning_content);
        reasoningSent = true;
      }
      if (payload.tool_calls) mergeToolCalls(toolAcc, payload.tool_calls);
      if (Object.keys(delta).length) controller.enqueue(encoder.encode(openAiChunk(id, modelId, delta)));
    } else if (typeName === "token_usage") {
      const usage = {
        prompt_tokens: Number(payload.prompt_tokens) || 0,
        completion_tokens: Number(payload.completion_tokens) || 0,
        total_tokens: Number(payload.total_tokens) || 0,
      };
      // 上游 token_usage 帧自带缓存字段（2026-10-30 直连实测：SOLO 免费通道
      // 30k 同前缀复放 + session_id 绑定仍恒 0，prompt_cache_pool_record 恒
      // null —— 缓存池只留给官方 agent 管线，代理侧无法开启）。字段照读照发：
      // readCacheTokens 认得这两个名字，面板/调用记录自动出数；上游哪天放开
      // 不用再改网关。
      const cacheRead = Number(payload.cache_read_input_tokens) || 0;
      const cacheCreate = Number(payload.cache_creation_input_tokens) || 0;
      if (cacheRead > 0) usage.cache_read_input_tokens = cacheRead;
      if (cacheCreate > 0) usage.cache_creation_input_tokens = cacheCreate;
      controller.enqueue(encoder.encode(openAiChunk(id, modelId, {}, undefined, usage)));
    } else if (typeName === "done") {
      if (toolAcc.size) {
        controller.enqueue(
          encoder.encode(
            openAiChunk(id, modelId, { tool_calls: buildToolCallDeltas(toolAcc) }, payload.finish_reason || "tool_calls")
          )
        );
      } else {
        controller.enqueue(encoder.encode(openAiChunk(id, modelId, {}, payload.finish_reason || "stop")));
      }
    } else if (typeName === "error") {
      // 上游错误事件（如 3003 context deadline exceeded）：客户端仍会看到这段文案，
      // 但这里必须留下诊断，调用记录才能把它标成失败而不是 200 成功。
      // first-wins：同一条流里可能连发多个 error 帧，首个才是根因，后面的多为级联。
      if (diag && !diag.error) {
        diag.error = {
          code: payload.code ?? null,
          message: String(payload.message || ""),
        };
      }
      logWarn("gateway", `[Trae] 上游错误事件 ${payload.code || ""}: ${payload.message || ""}`);
      const err = {
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        choices: [{ index: 0, delta: { content: `[Trae error ${payload.code || ""}] ${payload.message || ""}` }, finish_reason: "stop" }],
      };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(err)}\n\n`));
    }
  };

  return upstreamBody.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          if (line === "") {
            if (dataLines.length) {
              emit(controller, eventName, dataLines.join("\n"));
            }
            eventName = "";
            dataLines = [];
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
      },
      flush(controller) {
        if (dataLines.length) emit(controller, eventName, dataLines.join("\n"));
        if (!contentSent && !reasoningSent && toolAcc.size === 0) {
          controller.enqueue(encoder.encode(openAiChunk(id, modelId, { content: "" }, "stop")));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      },
    })
  );
}

export async function callTraeChat({ token, meta, bodyBuffer, modelId, providerId = "trae" }) {
  // 区域端点：CN 走 mchost.guru，国际走 core-normal.trae.ai（见 TRAE_REGIONS）
  const region = traeRegionConfig(providerId);
  // 把账号身份传进请求体：uid 参与会话 ID 派生（防跨账号撞会话号），
  // device/machine 是上游要求的设备标识（meta 有就复用，保持稳定）。
  const body = prepareTraeBody(bodyBuffer, modelId, {
    uid: meta?.uid || meta?.userId || "",
    deviceId: meta?.deviceId || meta?.checkinDeviceId || "",
    machineId: meta?.machineId || "",
    providerId,
  });
  let lastError = null;
  for (const host of region.agentHosts) {
    try {
      return await fetchWithHeadersTimeout(`${host}${TRAE.chatPath}`, {
        method: "POST",
        headers: traeHeaders(token, meta, { stream: true }),
        body: JSON.stringify(body),
      });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Trae 上游不可达");
}

export function wrapTraeResponse(res, modelId) {
  if (!res.ok || !res.body) return res;
  // diag 与流共享同一个对象引用：流跑到 error 事件时写入，调用方读完流即可读到
  const diag = { error: null };
  const wrapped = new Response(traeSseToOpenAI(res.body, modelId, diag), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
  wrapped.traeError = diag;
  return wrapped;
}

/**
 * 把挂在响应上的 Trae 诊断转成调用记录用的 error 标记。
 * 带上上游 code（`trae_upstream_error:3003`），否则运维还得去翻 logbuf 才知道原因。
 * 没有诊断时返回 null，便于与其它标记（复读截断等）用 join("+") 合并。
 */
export function traeErrorTag(res) {
  const err = res?.traeError?.error;
  if (!err) return null;
  const code = err.code;
  // 上游实测是数字；对象/负数/0 都当「无 code」，避免 [object Object] 或 :0 这种误导标记
  const codeStr = typeof code === "number"
    ? (Number.isFinite(code) && code > 0 ? String(code) : "")
    : typeof code === "string"
      ? code.trim()
      : "";
  return codeStr ? `trae_upstream_error:${codeStr}` : "trae_upstream_error";
}

async function jsonRequest(url, init = {}) {
  const effectiveInit = init.signal ? init : { ...init, signal: AbortSignal.timeout(20_000) };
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

/**
 * 续期（ExchangeToken 的 refreshToken 路径）。
 *
 * `ClientID` 必须优先用**凭据签发时上游回显的那把**（`authClientId`，参数由
 * 调用方从 meta 取），没有才按区域退回兜底常量。参考实现
 * （_ref-agent2providers/.../trae/refresh.rs::refresh_client_ids 与
 * credentials.rs 的 auth_client_id 注释）记录了生产事故：按 variant 现推
 * ClientID，而凭据当年是在别的 OAuth 应用 mint 的 → 上游回
 * `400 10101 "refresh token is not matched to the client"`，三条从 CPA 迁来的
 * 账号从第一次进入续期窗口起就续不上（假令牌对照回的是 `401 20101`，两种失败
 * 不同形）。所以「令牌归属」只认签发时回显值，区域兜底常量只给老数据用。
 *
 * 兜底按区域取（审查 P2-6）：参考 `client_id_for` 里国际谱系（非 solo 的
 * `intl`）默认是 IDE 那把 `ono9krqynydwx5`；国内本仓授权页是 SOLO
 * （auth_from=solo），沿用 `en1oxy7wnw8j9n`。见 `traeFallbackClientId`。
 *
 * 成功响应里的 `Result.ClientID` 是上游承认的归属，一并记进 `metaPatch.authClientId`
 * （字段名照参考实现/CPA 落盘），下次续期直接命中，不再靠常量猜。
 *
 * @param {string} refreshTokenValue
 * @param {string} [providerId] 决定区域端点（trae → CN / trae-intl → 国际）
 * @param {{authClientId?: string}} [options]
 */
export async function refreshTrae(refreshTokenValue, providerId = "trae", { authClientId = "" } = {}) {
  if (!refreshTokenValue) return null;
  // token 交换按区域走：CN api.trae.com.cn / 国际 icube-normal.trae.ai
  const region = traeRegionConfig(providerId);
  const ids = traeClientIdCandidates(providerId, authClientId);
  // ── 归属不匹配时换 ClientID 再试（审查 P2-6 / 参考 refresh.rs::client_ids）──
  // 存量账号可能是「在别的 OAuth 应用里 mint 的」：meta.authClientId 没记录时按
  // 区域回退的那把仍可能不对，上游回 400 10101 "refresh token is not matched to
  // the client"。参考实现按 [authClientId, 区域主 id, 另一把已知 id] 逐个试，
  // **只在明确的归属拒绝时**换 id；5xx / 网络错误 / 其它 4xx 一律不重试（一次性
  // refreshToken 发出后结果未知，重复消费只会把账号彻底废掉）。
  // 归属拒绝不算「结果未知」—— 上游明确说这枚 rt 不属于这个 ClientID，
  // 换 id 重试不会消耗它。
  for (let i = 0; i < ids.length; i++) {
    const candidate = ids[i];
    let outcome;
    try {
      outcome = await exchangeTraeRefresh(region, candidate, refreshTokenValue);
    } catch {
      // 网络错误：不再换 id 重发（参考 ExchangeOutcome::Fatal 同口径）
      return null;
    }
    if (outcome.ok) {
      const { result, accessToken } = outcome;
      let expiresIn = 86400;
      if (Number(result.TokenExpireAt) > 0) {
        const seconds = Number(result.TokenExpireAt) > 1e12
          ? Math.floor(Number(result.TokenExpireAt) / 1000)
          : Number(result.TokenExpireAt);
        expiresIn = Math.max(60, seconds - Math.floor(Date.now() / 1000));
      } else if (Number(result.TokenExpireDuration) > 0) {
        expiresIn = Number(result.TokenExpireDuration);
      }
      // 上游承认的归属：响应里没有就沿用本次用的那把（参考 refresh.rs 同款）。
      // 大写 ClientID 优先，小写与下划线形态按参考 first_string 的候选表兜底。
      const acknowledged = String(
        result.ClientID || result.clientId || result.client_id || ""
      ).trim();
      const nextAuthClientId = acknowledged || candidate;
      return {
        accessToken,
        refreshToken: result.RefreshToken || refreshTokenValue,
        expiresIn,
        // 只并这一个键：metaPatch 直接落进账号 meta（applyRefreshResult /
        // applyRefreshedToken 都认），authClientId 从此与凭据同生共死。
        metaPatch: { authClientId: nextAuthClientId },
      };
    }
    // 只有「归属不匹配」才值得换另一把 id 再试
    if (!outcome.mismatch) return null;
  }
  // 所有候选 id 都被判归属不匹配：按既有分类返回（null = 续期失败，保留旧 token）
  return null;
}

/**
 * 该账号续期时要依次尝试的 ClientID（参考 trae/src/refresh.rs::client_ids 同序）。
 *
 *   ① meta.authClientId（凭据签发时上游回显的那把）—— 有就最优先；
 *   ② 区域主 id（`traeFallbackClientId`：CN=solo / 国际=IDE）；
 *   ③ **另一把**已知 id（主 id 是 solo 就给 IDE，反之给 solo）。
 *
 * 去重，空值不参与。没有 authClientId 时就是 [区域主 id, 另一把]。
 */
export function traeClientIdCandidates(providerId = "trae", authClientId = "") {
  const primary = traeFallbackClientId(providerId);
  const other = primary === TRAE.clientId ? TRAE_IDE_CLIENT_ID : TRAE.clientId;
  const out = [];
  for (const id of [String(authClientId || "").trim(), primary, other]) {
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 判定响应是否「refresh token 与 ClientID 归属不匹配」（参考 errors.rs 的 10101 判据）。
 *
 * 判据与参考 errors::code / message 一致：错误信封里的 code == 10101（试图从
 * /error/code、code、Code、ResponseMetadata/Error/Code 等处取，取到整数），
 * 或 message 里含 "not matched to the client"。**必须同时是 400**：参考只在
 * `reply.status == 400 && (code == 10101 || message 匹配)` 时换 id。
 */
export function traeClientMismatch(status, body) {
  if (Number(status) !== 400) return false;
  const code = pickTraeErrorCode(body);
  if (code === 10101) return true;
  return String(pickTraeErrorMessage(body) || "").toLowerCase().includes("not matched to the client");
}

/** 从错误信封里取数字 code（参考 errors.rs::code 的候选顺序）。 */
function pickTraeErrorCode(body) {
  const candidates = [
    body?.error?.code,
    body?.error?.upstream_code,
    body?.code,
    body?.Code,
    body?.ResponseMetadata?.Error?.Code,
    body?.ResponseMetadata?.Error?.CodeN,
    body?.upstreamCode,
  ];
  for (const value of candidates) {
    const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
    if (Number.isFinite(n) && String(value ?? "").trim() !== "") return n;
  }
  return null;
}

/** 从错误信封里取 message（参考 errors.rs::message 的候选顺序）。 */
function pickTraeErrorMessage(body) {
  const candidates = [
    body?.error?.message,
    body?.message,
    body?.msg,
    body?.Message,
    body?.ResponseMetadata?.Error?.Message,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

/** 单次 ExchangeToken 调用。返回 {ok,result,accessToken} / {mismatch} / {} 表示普通失败。 */
async function exchangeTraeRefresh(region, clientId, refreshTokenValue) {
  const { res, body } = await jsonRequest(`${region.oauthHost}${TRAE.exchangePath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": `Trae/${TRAE.ideVersion}`,
    },
    body: JSON.stringify({
      ClientID: clientId,
      RefreshToken: refreshTokenValue,
      ClientSecret: "-",
      UserID: "",
    }),
  });
  const result = body?.Result || body?.result || {};
  const accessToken = result.Token || result.token;
  if (res.ok && accessToken) return { ok: true, result, accessToken };
  return { ok: false, mismatch: traeClientMismatch(res.status, body) };
}

export async function traeUserInfo(token, providerId = "trae") {
  // oauthHost 按区域取：CN api.trae.com.cn / 国际 icube-normal.trae.ai
  const region = traeRegionConfig(providerId);
  try {
    const { res, body } = await jsonRequest(`${region.oauthHost}${TRAE.userInfoPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": `Trae/${TRAE.ideVersion}`,
        "X-Cloudide-Token": token,
      },
      body: JSON.stringify({ ReqSource: "IDE", IDEVersion: TRAE.ideVersion }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const result = body?.Result || body?.result || {};
    return {
      uid: result.UserID ? String(result.UserID) : "",
      nickname: result.ScreenName ? String(result.ScreenName) : "",
      enterpriseId: result.EnterpriseID ? String(result.EnterpriseID) : "",
    };
  } catch {
    return null;
  }
}

/**
 * 每日签到。
 *
 * 关键判据（上游实测 实测，这是「假成功」陷阱的解药）：
 * **当日已签过的账号对任何 device_id 都回 `code:0`**，所以不能拿 claim 的返回码
 * 判成功。判定「这次真领到了」只看**同一 device_id 回查 status** 之后
 * `checked_in` 有没有翻转成 true。回查没确认就报 failed，绝不报「签到成功」。
 *
 * 一轮固定三发：status → claim → 回查 status，三发之间 device_id 保持不变。
 * 另外 claim 响应不保证给数额，别拿它的 credits 当奖励数。
 */
export async function traeCheckin(token, meta = {}) {
  const deviceId = newCheckinDeviceId();
  // 签到按区域：CN api.trae.cn / 国际 grow-normal.trae.ai
  const region = traeRegionConfig(meta.providerId);
  const call = (path) => jsonRequest(`${region.ugHost}${path}`, {
    method: "POST",
    headers: ugHeaders(token, meta, deviceId),
    body: "{}",
  });
  try {
    const status = await call(TRAE.checkinStatusPath);
    const st = status.body || {};
    if (!status.res.ok) {
      return { status: "failed", message: st.message || st.msg || `HTTP ${status.res.status}` };
    }
    if (isCheckedIn(st)) {
      return { status: "already", message: "今日已签到" };
    }
    if (st.enable === false || st.enabled === false) {
      return { status: "no-activity", message: "签到活动未开放" };
    }

    const claim = await call(TRAE.checkinClaimPath);
    const claimBody = claim.body || {};
    // 9074：本次活动期内已有签到记录（一发即回报，当日不自动重试）
    if (Number(claimBody.code) === 9074) {
      return { status: "already", message: "今日已签到（活动期内已领）" };
    }

    // 回查确认：claim 回 code:0 不代表真领到（已签过的账号也回 0）
    await new Promise((r) => setTimeout(r, 800));
    const verify = await call(TRAE.checkinStatusPath);
    const vb = verify.body || {};
    if (isCheckedIn(vb)) {
      return { status: "checked-in", message: "签到成功" };
    }
    // 未确认翻转：如实报未成功，而不是「成功但没积分」
    const hint = Number(claimBody.code) === 0
      ? "签到未确认（上游返回成功但状态未翻转，可能本轮未中签）"
      : claimBody.message || claimBody.msg || "签到未成功";
    return { status: "failed", message: hint };
  } catch (err) {
    return { status: "failed", message: err.message || "Trae 签到失败" };
  }
}

/** 判定上游状态里的「今日已签」标记（字段名在两种形态间变过）。 */
export function isCheckedIn(body) {
  if (!body || typeof body !== "object") return false;
  const data = body.data && typeof body.data === "object" ? body.data : body;
  return data.checked_in === true
    || data.did_checked_in === true
    || data.checkedIn === true
    || data.today_checked_in === true;
}

/**
 * 额度/用量查询。
 *
 * 两条纪律（上游实测 踩过的坑）：
 *   · **缺失 ≠ 0**：读一个不存在的字段当 0，会把 Free/SOLO 账户渲染成「剩余 0」。
 *     只有真正读到才计入；一个字段都没有就如实说「未知」。
 *   · **-1 是「不限」不是「耗尽」**：上游给 -1 表示不限额，此时整体按不限处理。
 *
 * quota 有三层，取第一层带任何已知字段的：
 *   entitlement_base_info.quota → product_extra.subscription_extra.quota
 *   → product_extra.package_extra.quota
 *
 * 同时读 `ide_user_pay_status`（免费/SOLO 账户的 ent_usage 里压根没有可解析的
 * quota，只读它会整列显示 --/0）。
 */
export async function traeUsage(token, meta = {}) {
  try {
    const headers = ugHeaders(token, meta);
    // 额度查询按区域：CN api.trae.cn / 国际 grow-normal.trae.ai
    const usageRegion = traeRegionConfig(meta.providerId);
    const [{ res, body }, payStatus] = await Promise.all([
      jsonRequest(`${usageRegion.ugHost}${TRAE.entUsagePath}`, { method: "POST", headers, body: "{}" }),
      jsonRequest(`${usageRegion.ugHost}${TRAE.payStatusPath}`, { method: "POST", headers, body: "{}" }).catch(() => null),
    ]);
    if (!res.ok) throw new Error(body?.message || `HTTP ${res.status}`);
    const packs = Array.isArray(body?.user_entitlement_pack_list) ? body.user_entitlement_pack_list : [];
    const agg = aggregatePacks(packs);
    const plan = planFromPayStatus(payStatus?.body) || agg.plan;
    return { ...agg, plan };
  } catch (err) {
    return { error: err.message || "Trae 额度查询失败" };
  }
}

/** 取包的生效 quota（三层探测，第一层带任何已知字段的胜出）。 */
export function effectivePackQuota(pack) {
  const base = pack?.entitlement_base_info || {};
  const extra = base.product_extra || {};
  const layers = [
    base.quota,
    extra.subscription_extra?.quota,
    extra.package_extra?.quota,
  ];
  for (const layer of layers) {
    if (layer && typeof layer === "object" && hasKnownQuotaField(layer)) return layer;
  }
  return null;
}

function hasKnownQuotaField(q) {
  return ["basic_usage_limit", "bonus_usage_limit", "credits_limit", "premium_model_fast_request_limit", "solo_agent_parallel_limit"]
    .some((k) => q[k] != null);
}

/** 包是否参与聚合：product_type 3 是兑换码活动包（上游明确排除），is_hide / status 3 也排除。 */
export function isActivePack(pack) {
  const base = pack?.entitlement_base_info || {};
  if (Number(base.product_type) === 3) return false;
  if (base.is_hide === true) return false;
  if (base.status != null && Number(base.status) === 3) return false;
  return true;
}

/**
 * 聚合可见包的额度。
 * `limit` / `used` / `remain` 只在**至少读到过一个数值字段**时给出具体值，
 * 否则为 null（表示「未知」，而不是 0）。
 */
/**
 * 聚合权益包。
 *
 * ── 为什么要同时给「合计」和「分桶」────────────────────────────
 * 客户端 (commercial-config-sdk::deriveCreditsUsage) 只算合计：
 *     totalLimit += pack.quota.creditsLimit
 *     totalUsed  += pack.usage.creditsAmount
 * 但**每个包自己的到期时间**保留在 `pack.endTime`
 * （= `entitlement_base_info.end_time`），用量页就是这样一行一个包地
 * 显示「每月登录赠送 500/500 2026/11/30 23:59 到期」的。
 *
 * 旧实现只返回合计，`traeQuota` 又把它塞成单行 `resetAt: null`，
 * 于是页面上所有积分都显示「永久」——这就是这次报的问题。
 *
 * 所以这里同时返回：
 *   · 顶层 limit/used/remain —— 供总额度与选号使用（口径不变）
 *   · `buckets[]` —— 每个包一行，带 name / total / used / expiresAt
 */
export function aggregatePacks(packs) {
  const active = (Array.isArray(packs) ? packs : []).filter(isActivePack);
  let limit = 0;
  let used = 0;
  let unlimited = false;
  let seen = false;
  let plan = null;
  let soloParallel = null;
  const buckets = [];
  for (const pack of active) {
    const q = effectivePackQuota(pack);
    const usage = pack?.usage || {};
    const creditsLimit = q?.credits_limit;
    const creditsUsed = usage.credits_amount;
    if (creditsLimit != null) {
      const l = Number(creditsLimit);
      if (l === -1) unlimited = true;
      else if (Number.isFinite(l)) { limit += l; seen = true; }
    }
    if (creditsUsed != null && Number.isFinite(Number(creditsUsed))) {
      used += Number(creditsUsed);
      seen = true;
    }
    const parallel = q?.solo_agent_parallel_limit;
    if (parallel != null && Number.isFinite(Number(parallel)) && Number(parallel) > 0) {
      soloParallel = Math.max(soloParallel ?? 0, Number(parallel));
    }
    const desc = String(pack?.display_desc || "").trim();
    if (desc && !plan) plan = desc;

    // ── 分桶：一个包 = 一行积分，带它自己的到期时间 ──────────────
    // end_time 上游给的是**秒级**时间戳（实测 1764… 这种 10 位）；
    // 也兼容毫秒与 ISO 字符串，无法解析就是永久（null）。
    const base = pack?.entitlement_base_info || {};
    const expiresAt = toMs(base.end_time ?? base.endTime ?? pack?.end_time);
    const bucketTotal = Number.isFinite(Number(creditsLimit)) ? Number(creditsLimit) : null;
    const bucketUsed = Number.isFinite(Number(creditsUsed)) ? Number(creditsUsed) : 0;
    if (bucketTotal != null && bucketTotal > 0) {
      buckets.push({
        name: desc || String(base.product_id || "Trae 积分"),
        total: bucketTotal,
        used: Math.min(bucketUsed, bucketTotal),
        expiresAt,
      });
    } else if (bucketTotal === -1) {
      buckets.push({ name: desc || "Trae 积分", total: -1, used: bucketUsed, expiresAt, unlimited: true });
    }
  }
  const remain = unlimited ? -1 : seen ? Math.max(0, limit - used) : null;
  return {
    remain,
    limit: seen ? (unlimited ? -1 : limit) : null,
    used: seen ? used : null,
    packs: active.length,
    unlimited,
    ...(buckets.length ? { buckets } : {}),
    ...(soloParallel != null ? { soloParallel } : {}),
    ...(plan ? { plan } : {}),
  };
}

/** 时间统一成毫秒；无法解析 → null（永久）。兼容秒 / 毫秒 / ISO 字符串。 */
function toMs(raw) {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n < 100_000_000_000 ? n * 1000 : n;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** 从 pay_status 里读套餐名（免费计划也要如实显示）。 */
export function planFromPayStatus(body) {
  if (!body || typeof body !== "object") return null;
  const data = body.data && typeof body.data === "object" ? body.data : body;
  const name = data.plan_name || data.planName || data.product_name;
  return name ? String(name).slice(0, 40) : null;
}

/**
 * 构造授权页 URL。
 *
 * `auth_callback_url` **刻意不编码**：官方授权页在前端拿正则硬校验它必须是
 * `^http://127.0.0.1:<port>/authorize$`，URLSearchParams 会把它编成
 * `http%3A%2F%2F...`，编码后正则就匹配不上，登录页直接拒绝。
 * 同理 device_id 必须是 16 位纯数字、machine_id 是 uuid 形态。
 */
export function buildTraeLoginUrl(machineId, deviceId, callbackUrl, providerId = "trae") {
  const trace = `${machineId}${deviceId}`.slice(-16);
  const q = new URLSearchParams({
    login_version: "1",
    auth_from: "solo",
    login_channel: "native_ide",
    plugin_version: "2.3.62834",
    auth_type: "local",
    client_id: TRAE.clientId,
    redirect: "0",
    login_trace_id: trace,
    machine_id: machineId,
    device_id: deviceId,
    x_device_id: deviceId,
    x_machine_id: machineId,
    x_device_brand: "PC",
    x_device_type: "PC",
    x_os_version: "1.0",
    x_app_version: TRAE.ideVersion,
    x_app_type: "stable",
  });
  const encoded = q.toString();
  const withCallback = callbackUrl
    ? `${encoded}&auth_callback_url=${String(callbackUrl)}`
    : encoded;
  // 授权页域必须分家：CN www.trae.cn / 国际 www.trae.ai。
  // 拿 CN 域给国际账号登录，用户会在错的账号体系上授权、走完也不回调。
  return `${traeRegionConfig(providerId).consoleHost}/authorization?${withCallback}`;
}

function parseJsonParam(value) {
  if (!value) return null;
  for (const candidate of [value, (() => { try { return decodeURIComponent(value); } catch { return value; } })()]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // 尝试下一个候选
    }
  }
  return null;
}

/** 解析回调链接，返回原始凭证字段（不落盘）。 */
export function parseTraeCallback(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("回调链接格式不合法");
  }
  const q = url.searchParams;
  const userInfo = parseJsonParam(q.get("userInfo")) || {};
  const userJwt = parseJsonParam(q.get("userJwt")) || {};
  const refreshToken = q.get("refreshToken") || userJwt.RefreshToken || "";
  const accessToken = refreshToken ? "" : userJwt.Token || "";
  if (!refreshToken && !accessToken) throw new Error("回调链接里没有 refreshToken 或 userJwt.Token");
  return {
    refreshToken: refreshToken || null,
    accessToken: accessToken || null,
    uid: userInfo.UserID ? String(userInfo.UserID) : "",
    nickname: userInfo.ScreenName ? String(userInfo.ScreenName) : "",
    enterpriseId: userInfo.TenantID ? String(userInfo.TenantID) : "",
    expiresAt: Number(userJwt.TokenExpireAt) || 0,
  };
}

export async function exchangeTraeFromCallback(callback, meta = {}) {
  let accessToken = callback.accessToken;
  let refreshToken = callback.refreshToken;
  let expiresIn = 86400;
  let authClientId = "";
  if (refreshToken) {
    // 区域沿用发起时的 providerId（登录路径本来就传了，见 accounts/login-flows.js）。
    // 归属显式传本仓授权页用的那把 SOLO ClientID（buildTraeLoginUrl 的
    // `client_id` 恒为 TRAE.clientId）：这枚 rt 就是本仓授权页刚换出来的，
    // 用别的归属去 ExchangeToken 会 10101。**不**按区域兜底 —— 区域兜底只服务
    // 续期路径里没有 authClientId 的存量/迁移账号（见 traeFallbackClientId）。
    // 回调本身不带 authClientId（参考 Callback 的字段表里没有它）。
    const refreshed = await refreshTrae(refreshToken, meta.providerId || "trae", {
      authClientId: TRAE.clientId,
    });
    if (!refreshed) throw new Error("Trae ExchangeToken 失败，请重新登录");
    accessToken = refreshed.accessToken;
    refreshToken = refreshed.refreshToken;
    expiresIn = refreshed.expiresIn;
    // 签发方回显的归属：落进 meta.authClientId（字段名照参考实现/CPA 落盘），
    // 下次续期直接用它，不再靠常量猜。
    authClientId = String(refreshed.metaPatch?.authClientId || "").trim();
  }
  let uid = callback.uid;
  let nickname = callback.nickname;
  if (accessToken) {
    try {
      const { res, body } = await jsonRequest(`${traeRegionConfig(meta.providerId).oauthHost}${TRAE.userInfoPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": `Trae/${TRAE.ideVersion}`,
          "X-Cloudide-Token": accessToken,
        },
        body: JSON.stringify({ ReqSource: "IDE", IDEVersion: TRAE.ideVersion }),
      });
      if (res.ok && body?.Result?.UserID) {
        uid = String(body.Result.UserID);
        nickname = body.Result.ScreenName || nickname;
      }
    } catch {
      // 用户信息拉取失败不阻断入池
    }
  }
  if (!uid) throw new Error("无法从回调或 GetUserInfo 获取 UID");
  return {
    accessToken,
    refreshToken,
    expiresIn,
    meta: {
      uid,
      nickname,
      machineId: meta.machineId || "",
      deviceId: meta.deviceId || "",
      enterpriseId: callback.enterpriseId,
      // 只在知道时写：空串落盘会把 CPA 迁来的 authClientId 抹掉
      ...(authClientId ? { authClientId } : {}),
    },
  };
}
