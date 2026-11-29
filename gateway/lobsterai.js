/**
 * LobsterAI（有道龙虾）网关通道：登录、续期、模型、聊天。
 *
 * ── 协议全景（详见 accounts/providers/lobsterai.js 的注释）
 *   换 token / 续期不带 Authorization；对话 / 模型 / 余额带 Bearer。
 *   统一信封 `{code, msg, data}`，`code !== 0` 即失败 —— **chat 端点例外，是裸 SSE**。
 *
 * ── 为什么这个文件是「移植」而不是「照抄」
 *   参考实现是 TypeScript + 它自己的类型体系（`LobsteraiProduct` /
 *   `LobsteraiCredential` / 自建 http 工具）。本仓是 JS + 自己的 fetch 约定
 *   （directFetch / relayFetch）+ 自己的错误分类（UpstreamError）。
 *   所以：**协议事实逐字照搬**（端点、字段名、头、信封判据），
 *   而**代码形态按本仓写**。这正是「逐字移植原则」的要求：不要自创字段，
 *   但也不必复制人家的类型系统。
 *
 * ── 三个必须保持的事实（改任何一个都会静默坏）
 *   ① refresh 请求体必须带 uuid / firstKeyfrom / latestKeyfrom；
 *   ② chat 端点只支持 SSE，且返回裸帧（不套信封）；
 *   ③ `X-LobsterAI-Client-Capabilities` 必须声明两项能力，否则
 *      模型列表少一个模型、`reasoning_effort:"off"` 会 500。
 */

import { randomUUID, createHash } from "node:crypto";
import { logWarn } from "./logbuf.js";
import { getProvider } from "../accounts/providers.js";

const CFG = () => getProvider("lobsterai");
const TIMEOUT = 30_000;

/**
 * 客户端版本号缓存（12 小时）：登录与续期都要带它，不做缓存会多一次跨域请求。
 *
 * ※ 参考实现还有「签到」功能会用它，本仓**尚未移植签到**（见文件末尾 TODO）。
 */
let versionCache = { at: 0, value: "" };
const VERSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_KEYFROM = "official";

/**
 * 归一化渠道标记（firstKeyfrom / latestKeyfrom）：
 * 官方客户端与 opencode-lobster-auth 均为 `"official"`；旧版误传 13 位毫秒时间戳
 * 会被上游识别为第三方反代指纹，此处自动规整回 `"official"`。
 */
function normalizeKeyfrom(value) {
  const s = String(value ?? "").trim();
  if (!s || /^\d{10,}$/.test(s)) return DEFAULT_KEYFROM;
  return s;
}

/** 构造与官方客户端一致的 `User-Agent: LobsterAI/<version>`。 */
function resolveUserAgent(cfg, clientVersion = "") {
  const v = String(clientVersion || "").trim();
  if (v) return `LobsterAI/${v}`;
  return cfg?.userAgent || `LobsterAI/${cfg?.fallbackClientVersion || "2026.11.20"}`;
}

/**
 * 匿名请求头（换 token / 续期用 —— 这两个端点**不带** Authorization）。
 */
function anonymousHeaders(cfg, clientVersion = "") {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": resolveUserAgent(cfg, clientVersion),
  };
  if (clientVersion) headers["X-LobsterAI-Client-Version"] = clientVersion;
  return headers;
}

/**
 * 带鉴权的请求头（对话 / 模型 / 余额）。
 *
 * `X-LobsterAI-Client-Version` 与 `User-Agent` 同步使用真实版本号；
 * `X-LobsterAI-Client-Capabilities` 必须带（见文件头第③条）。
 */
export function lobsteraiHeaders(cfg, token, clientVersion = "") {
  const headers = {
    Accept: "text/event-stream",
    "Content-Type": "application/json",
    "User-Agent": resolveUserAgent(cfg, clientVersion),
    "X-LobsterAI-Client-Capabilities": cfg.clientCapabilities,
    Authorization: `Bearer ${token}`,
  };
  if (clientVersion) headers["X-LobsterAI-Client-Version"] = clientVersion;
  return headers;
}

/**
 * 解析统一信封。`code !== 0` 即失败。
 *
 * 参考实现的 `parseLobsteraiEnvelope` 也是这个判据；这里额外把
 * 「响应根本不是对象」也归为失败，避免 `data.code` 读 undefined 时误判成功。
 */
export function parseLobsteraiEnvelope(payload) {
  if (!payload || typeof payload !== "object") {
    return { ok: false, code: -1, message: "响应不是 JSON 对象" };
  }
  const code = Number(payload.code);
  if (!Number.isFinite(code)) {
    return { ok: false, code: -1, message: "响应缺少 code 字段" };
  }
  if (code !== 0) {
    return { ok: false, code, message: envelopeMessage(payload, code) };
  }
  const data = payload.data;
  if (!data || typeof data !== "object") {
    return { ok: false, code: -1, message: "响应缺少 data 字段" };
  }
  return { ok: true, data };
}

/**
 * 取错误文案。
 *
 * ★ 2026-11-22 修（独立审查 P1-1）：上游真实响应用的是 **`message`**，不是 `msg`。
 *   实测三次（models 无 token / exchange 假码 / profile 匿名）全部返回
 *   `{"code":40100,"message":"登录已过期，请重新登录","data":null}`。
 *   第一版只读 `payload.msg` → 服务端的可读原因被丢弃，用户看到的是
 *   「业务码 40102」而不是「无效或已过期的授权码」。
 *
 *   四个候选都读（`msg` / `message` / `errmsg` / `error`）：上游不同端点历史上
 *   用过不同名字，参考实现也是 `msg || message` 两级回退。这里再宽一点，
 *   因为「多认一个字段名」的代价只是多一次属性读取，而「漏认」的代价是
 *   错误信息对用户完全不可读。
 */
function envelopeMessage(payload, code) {
  for (const key of ["msg", "message", "errmsg", "error"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return `业务码 ${code}`;
}

/** 安全取字符串（后端可能把数字返回成 number）。 */
function str(source, key) {
  const value = source?.[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/**
 * 取客户端版本号（带 12h 缓存）。
 *
 * 该端点**不是统一信封**：`code`/`msg` 在外层，载荷在 `data.value`。
 * 拉不到就回落到常量，并记一条日志 —— 宁可发一个稍旧的版本号，
 * 也别让用户完全登录不了（后端对 version 不强校验：参考实现记录 Go 侧
 * 一直发假值 0.1.0 也没失败）。
 */
export async function lobsteraiClientVersion(fetchFn) {
  const now = Date.now();
  if (versionCache.value && now - versionCache.at < VERSION_TTL_MS) return versionCache.value;
  const cfg = CFG();
  try {
    const res = await fetchFn(cfg.clientVersionApi, {
      headers: { Accept: "application/json", "User-Agent": cfg.userAgent },
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json().catch(() => null);
    // ★ 2026-11-22 修（独立审查 P2-1）：该响应**同时**有 `version: "2026.11.20"`
    //   与 `date: "2026-11-20"`（实测两个字段都在）。第一版读 `date` →
    //   发给上游的版本头是 `2026-11-20`（横杠形态），与官方客户端的点分形态不符。
    //   优先读 `version`，`date` 只作兜底（并把横杠归一成点分）。
    const value = json?.data?.value;
    const raw = str(value, "version") || str(value, "date").replace(/-/g, ".");
    // 版本号是日期式（2026.11.20）：主干必须是点分数字，锚定到结尾防误收。
    if (/^\d+(?:\.\d+)+$/.test(raw)) {
      versionCache = { at: now, value: raw };
      return raw;
    }
    logWarn("lobsterai", `版本号格式异常（${raw || "空"}），回落到 ${cfg.fallbackClientVersion}`);
  } catch (err) {
    logWarn("lobsterai", `版本号拉取失败：${err?.message || err}，回落到 ${cfg.fallbackClientVersion}`);
  }
  versionCache = { at: now, value: cfg.fallbackClientVersion };
  return cfg.fallbackClientVersion;
}

/**
 * 生成一次登录会话。
 *
 * `uuid` 与 `firstKeyfrom` 需随凭据持久化并在续期时原样回传。
 * ★ 2026-11-29 纠正：官方客户端与 opencode-lobster-auth 的 `firstKeyfrom` /
 *   `latestKeyfrom` 均为渠道标识 `"official"`，而非毫秒时间戳。
 */
export function createLobsteraiLoginSession() {
  return { uuid: randomUUID(), firstKeyfrom: DEFAULT_KEYFROM };
}

/**
 * 构造 portal 登录 URL。
 *
 * 形态（照抄官方客户端 `main.go:225-228`）：
 *   `{portal}/portal#/login?source=electron&redirect_uri=...&state=...`
 *
 * 三个参数的约束：
 *   · `source=electron` —— 声明登录来源是桌面客户端；
 *   · `redirect_uri` —— **必须**是 `http://127.0.0.1:{port}/auth/callback`
 *     形态，登录页会校验（用别的形态登录页直接拒绝）；
 *   · `state` —— 防 CSRF 的一次性随机串，回调时原样带回比对。
 *
 * ⚠️ 用 URLSearchParams 而不是手工拼：`redirect_uri` 含 `://` 与 `:`
 * 必须百分号编码，手工拼极易漏编码导致登录页校验失败（参考实现专门记了这条）。
 * 但 hash 段不能用 URL.searchParams 构造（它属于 fragment），故显式拼装。
 */
export function buildLobsteraiLoginUrl(port, state, cfg = CFG()) {
  const redirectUri = `http://127.0.0.1:${port}${cfg.callbackPath}`;
  const query = new URLSearchParams({ source: "electron", redirect_uri: redirectUri, state });
  return `${cfg.portalBase}/portal#/login?${query.toString()}`;
}

/**
 * 用授权码换凭据。
 *
 * 请求体**必须**含 5 个字段：`authCode` / `firstKeyfrom` / `latestKeyfrom` /
 * `uuid` / `version`。该端点**不需要** Authorization（此时还没有 token）。
 *
 * @param {string} code 回调里的 `code`（真实参数名；历史构建用过 `authCode`，后端两种都认）
 * @param {{uuid:string, firstKeyfrom:string}} session
 * @param {string} clientVersion
 * @param {Function} fetchFn directFetch / relayFetch
 * @returns {Promise<{accessToken:string, refreshToken:string, expiresAt:string|null, uid:string, userId:string, nickname:string, latestKeyfrom:string}>}
 */
export async function exchangeLobsteraiAuthCode(code, session, clientVersion, fetchFn) {
  const cfg = CFG();
  const firstKeyfrom = normalizeKeyfrom(session?.firstKeyfrom);
  const latestKeyfrom = DEFAULT_KEYFROM;
  const body = {
    authCode: String(code || ""),
    firstKeyfrom,
    latestKeyfrom,
    uuid: session.uuid,
    version: clientVersion,
  };
  let res;
  try {
    res = await fetchFn(`${cfg.apiBase}${cfg.endpoints.exchange}`, {
      method: "POST",
      headers: anonymousHeaders(cfg, clientVersion),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.requestTimeoutMs || TIMEOUT),
    });
  } catch (err) {
    throw new Error(`LobsterAI 换取凭据网络失败：${err?.message || err}`);
  }
  const json = await res.json().catch(() => null);
  const envelope = parseLobsteraiEnvelope(json);
  if (!envelope.ok) {
    throw new Error(`LobsterAI 换取凭据失败（HTTP ${res.status}）：${envelope.message}`);
  }
  const data = envelope.data;
  const accessToken = str(data, "accessToken");
  if (!accessToken) throw new Error("LobsterAI 换取凭据成功但响应缺 accessToken");

  // ★ 2026-11-22 修（独立审查 P1-4）：用户信息在 **`data.user`** 嵌套对象里，
  //   不在 data 顶层。参考实现（对齐 Go main.go:297-306）读的是
  //   `data.user.{id,userId,yid,nickname}`。
  //   第一版在顶层读 → uid/userId/nickname 恒空 → 所有账号 label 都落到
  //   "LobsterAI"，多账号无法区分。
  //
  // 兼容两层：先找 data.user，找不到再退回顶层（上游若改回扁平结构也不坏）。
  const user = (data.user && typeof data.user === "object") ? data.user : data;
  // ★ 账号标识的兜底：上游万一没给 uid，用 accessToken 的 sha256 前 16 位。
  //   必须兜底 —— 否则多账号的 label 全一样（"LobsterAI"），账号池里分不清谁是谁。
  //   用哈希而不是截取 token 前缀：token 是凭据，不能出现在任何展示字段里。
  const uid = str(user, "uid") || str(user, "id")
    || createHash("sha256").update(accessToken).digest("hex").slice(0, 16);
  const userId = str(user, "userId") || str(user, "user_id") || str(user, "yid") || "";
  const nickname = str(user, "nickname") || "";

  return {
    accessToken,
    refreshToken: str(data, "refreshToken"),
    expiresAt: str(data, "expiresAt") || str(data, "expires_at") || null,
    uid,
    userId,
    nickname,
    latestKeyfrom,
  };
}

/**
 * 续期。
 *
 * ★ 请求体必须带 `firstKeyfrom` / `latestKeyfrom` / `uuid` —— 只带 refreshToken
 *   会失败。这三个字段来自 account.meta（登录时写入）。
 *
 * ★ `latestKeyfrom` **刻意不更新**（2026-11-22 第二轮审查 P1-新B 纠正）：
 *   字段名叫「最近活动」，语义上「刷新即活动、理应更新」更直觉，但唯一在生产
 *   验证过的实现（Go 版）从不更新它 —— 续期时原样回发登录那一刻的值。
 *   若服务端对该字段有校验，自作聪明地更新会让续期失败，而失败若落成 40100
 *   就会把健康账号判成 credential_invalid。所以照 Go 做，见下方实现处注释。
 *
 * @returns {Promise<{accessToken:string, refreshToken?:string, expiresAt:string|null}>}
 */
export async function refreshLobsteraiToken(account, fetchFn) {
  const cfg = CFG();
  const meta = account?.meta || {};
  const refreshToken = account?.refreshToken || meta.refreshToken || "";
  const uuid = str(meta, "uuid");
  const rawFirstKeyfrom = str(meta, "firstKeyfrom");
  if (!isUsableRefreshToken(refreshToken)) {
    throw Object.assign(new Error("LobsterAI 无可用 refresh_token，需要重新登录"), { invalid: true });
  }
  // uuid / firstKeyfrom 缺失时无法续期 —— 这是结构性缺失，不是临时故障
  if (!uuid || !rawFirstKeyfrom) {
    throw Object.assign(
      new Error("LobsterAI 凭据缺少 uuid/firstKeyfrom，无法续期（需重新登录一次以补齐）"),
      { invalid: true },
    );
  }
  // ★ 2026-11-29 修正（对标 opencode-lobster-auth）：
  //   旧版误沿用 Go 实现里的 13 位毫秒时间戳，属于反代指纹；此处通过 normalizeKeyfrom
  //   把旧时间戳统一规整为 `"official"`，非时间戳渠道标识（若有）仍原样回发。
  const firstKeyfrom = normalizeKeyfrom(rawFirstKeyfrom);
  const latestKeyfrom = normalizeKeyfrom(str(meta, "latestKeyfrom") || rawFirstKeyfrom);
  const version = await lobsteraiClientVersion(fetchFn);
  const body = {
    refreshToken,
    firstKeyfrom,
    latestKeyfrom,
    uuid,
    version,
  };
  let res;
  try {
    res = await fetchFn(`${cfg.apiBase}${cfg.endpoints.refresh}`, {
      method: "POST",
      headers: anonymousHeaders(cfg, version),   // ★ 续期不带 Authorization，但 UA/版本头与官方一致
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.requestTimeoutMs || TIMEOUT),
    });
  } catch (err) {
    throw new Error(`LobsterAI 续期网络失败：${err?.message || err}`);
  }
  const json = await res.json().catch(() => null);
  const envelope = parseLobsteraiEnvelope(json);
  if (!envelope.ok) {
    // ★ 2026-11-22 修（独立审查 P1-2）：**必须区分「凭据死了」与「上游抖了」**。
    //
    // 第一版把任何信封失败都判 `invalid: true` → doRefresh 抛 credential_invalid
    // → 账号被**永久钉死**（markAccountInvalid）。后果：上游一次 502/504 返回
    // HTML 错误页，res.json() 得 null → 「响应不是 JSON 对象」→ 整批账号失效，
    // 用户只能一个个重新登录。这是「一次上游抖动批量杀号」级别的缺陷。
    //
    // 判据（对齐参考实现的 classifyLobsteraiError）：
    //   · HTTP 5xx / 网络异常 / 响应不是 JSON  → **可重试**，不判死；
    //   · 业务码是「会话已死」语义（40100/40101/40102/40300 段）→ 判死；
    //   · 其余业务码（参数类等）→ 不判死（不是凭据的问题）。
    throw Object.assign(
      new Error(`LobsterAI 续期失败（HTTP ${res.status}）：${envelope.message}`),
      { invalid: isTerminalRefreshFailure(res.status, envelope.code) },
    );
  }
  const data = envelope.data;
  const accessToken = str(data, "accessToken");
  if (!accessToken) {
    // 信封成功但没 token：这是上游的响应形状问题，不一定是凭据失效。
    // 按「可重试」处理更安全（宁可多重试一次，也不要把健康账号钉死）。
    throw new Error("LobsterAI 续期返回成功但响应缺 accessToken");
  }
  return {
    accessToken,
    refreshToken: str(data, "refreshToken") || refreshToken,
    expiresAt: str(data, "expiresAt") || str(data, "expires_at") || null,
    // 返回值里**刻意不带 latestKeyfrom 的更新**：它恒等于登录时的值（见上方注释）。
    // 调用方因此也不需要 metaPatch 写回 —— 第一次写进 meta 之后就再不改。
  };
}

function isUsableRefreshToken(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 这次续期失败是否意味着「凭据真的死了」（可以永久停用账号）。
 *
 * 判据来自实测错误码 + 参考实现的 classifyLobsteraiError：
 *   · 40100「登录已过期，请重新登录」— 会话已死 → 终态
 *   · 40101 / 40102 — 令牌/授权码无效 → 终态
 *   · 403xx — 无权限（账号被封/被禁）→ 终态
 *   · HTTP 5xx / 429 — 上游故障或限流 → **不终态**（重试即可）
 *   · 其它业务码（参数类）→ 不终态
 *
 * 方向是「宁可重试，不要误杀」：误杀一个健康账号的代价是用户必须重新登录，
 * 而多重试一次的代价只是一次上游请求。
 */
export function isTerminalRefreshFailure(httpStatus, businessCode) {
  if (httpStatus >= 500 && httpStatus <= 599) return false;
  if (httpStatus === 429) return false;
  const code = Number(businessCode);
  if (!Number.isFinite(code)) return false;
  // 40302 为临时限制（TEMP_RESTRICTED），并非永久封号
  if (code === 40302) return false;
  // 40100 / 40101 / 40102：会话或令牌失效
  if (code === 40100 || code === 40101 || code === 40102) return true;
  // 403xx 段：无权限 / 永久封禁
  if (code >= 40300 && code < 40400) return true;
  return false;
}

/** 解析上游时间串（无偏移量时按北京时间 UTC+08:00 处理，避免 UTC 服务器差 8 小时）。 */
function parseLobsteraiTimestampMs(raw) {
  let s = String(raw || "").trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) s = s.replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const withSeconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) ? `${s}:00` : s;
    s = `${withSeconds}+08:00`;
  }
  return Date.parse(s);
}

/**
 * 拉模型清单。
 *
 * `GET /api/models/available?firstKeyfrom=official&latestKeyfrom=official`（Bearer）。
 * 过滤 `accessible === false` 的未开放条目。
 *
 * @returns {Promise<Array<{id:string,name:string}>>}
 */
export async function lobsteraiModels(account, token, fetchFn) {
  const cfg = CFG();
  const version = await lobsteraiClientVersion(fetchFn);
  const query = new URLSearchParams({ firstKeyfrom: DEFAULT_KEYFROM, latestKeyfrom: DEFAULT_KEYFROM });
  const res = await fetchFn(`${cfg.apiBase}${cfg.endpoints.models}?${query.toString()}`, {
    method: "GET",
    headers: { ...lobsteraiHeaders(cfg, token, version), Accept: "application/json" },
    signal: AbortSignal.timeout(cfg.requestTimeoutMs || TIMEOUT),
  });
  const json = await res.json().catch(() => null);
  const envelope = parseLobsteraiEnvelope(json);
  if (!envelope.ok) throw new Error(`LobsterAI 模型列表失败（HTTP ${res.status}）：${envelope.message}`);
  const data = envelope.data;
  const list = Array.isArray(data) ? data
    : Array.isArray(data.models) ? data.models
    : Array.isArray(data.list) ? data.list
    : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || item.accessible === false) continue;
    const id = str(item, "model") || str(item, "id") || str(item, "modelId");
    if (!id) continue;
    const name = str(item, "modelName") || str(item, "name") || str(item, "displayName") || id;
    const isFree = item.limitedFreeActive === true;
    const rawRate = item.costMultiplier ?? item.rateMultiplier ?? item.multiplier;
    const parsedRate = rawRate !== null && rawRate !== undefined && rawRate !== "" ? Number(rawRate) : NaN;
    const rateMultiplier = isFree ? 0 : (Number.isFinite(parsedRate) && parsedRate >= 0 ? parsedRate : undefined);
    const contextWindow = Number(item.contextWindow);
    const supportsImages = item.supportsImage === true || item.supportsImages === true;
    const subPriority = item.subscriptionPriority === true;
    const tagText = str(item.customTag, "text");
    const rawDesc = str(item, "description");
    const desc = [tagText, rawDesc].filter((s, i, arr) => s && arr.indexOf(s) === i).join(" · ");
    out.push({
      id,
      name,
      ...(rateMultiplier !== undefined ? { rateMultiplier } : {}),
      ...(isFree ? { isFree: true } : {}),
      ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
      ...(supportsImages ? { supportsImages: true } : {}),
      ...(subPriority ? { subPriority: true } : {}),
      ...(desc ? { desc } : {}),
    });
  }
  return out;
}

/**
 * 积分余额。
 *
 * `GET /api/user/profile-summary`（Bearer），统一信封。
 * 字段名同样宽容读取 —— 参考实现把端点常量就近放在 credits 模块，
 * 我们统一放渠道常量的 endpoints 里（单一真相源）。
 */
export async function lobsteraiBalance(account, token, fetchFn) {
  const cfg = CFG();
  const version = await lobsteraiClientVersion(fetchFn);
  const res = await fetchFn(`${cfg.apiBase}${cfg.endpoints.profile}`, {
    method: "GET",
    headers: { ...lobsteraiHeaders(cfg, token, version), Accept: "application/json" },
    signal: AbortSignal.timeout(cfg.requestTimeoutMs || TIMEOUT),
  });
  const json = await res.json().catch(() => null);
  const envelope = parseLobsteraiEnvelope(json);
  if (!envelope.ok) throw new Error(`LobsterAI 余额查询失败（HTTP ${res.status}）：${envelope.message}`);
  const data = envelope.data;
  const num = (source, key) => {
    const v = Number(source?.[key]);
    return Number.isFinite(v) ? v : null;
  };

  // ★ 2026-11-22 修（独立审查 P1-3）：真实响应结构是
  //   `data.creditItems[]` + `data.totalCreditsRemaining`，不是扁平的
  //   balance/credits/points/total（第一版读那些字段 → 真跑必然全 null）。
  //
  //   creditItems 每个是「一笔发放」，带 `expiresAt`（会过期）。
  //   所以「总计」要自己按桶累加，不能只读一个标量。
  const items = Array.isArray(data.creditItems) ? data.creditItems : [];
  // ★ 2026-11-22 二修（第二轮审查 P1-新A：第一版字段名写错，真跑必空）
  //
  // 真实响应结构（参考实现 lobsterai-credits.ts:315/351 实测记录的形态）：
  //   `data.creditItems[]`，每项只有 **`creditsRemaining`** + `expiresAt` + 组标识，
  //   **没有面值字段**（第一版读的 `remainingCredits` 不存在，所以逐笔解析全空）。
  //
  // 「面值」只能推断：同组（label/type 相同）有效包的剩余量最大值。
  // 例：每日登录奖励每天发 100 → 6 个未用的包 max=100 → 都显示 100/100。
  // 只对**有效包**推断 —— 失效包当初面值可能不同，宁可显示未知。
  const expiring = [];
  const groupFace = new Map();
  const parsed = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const remaining = num(item, "creditsRemaining");
    if (remaining === null) continue;
    const expiresAt = str(item, "expiresAt") || str(item, "expireAt");
    const group = str(item, "label") || str(item, "type") || str(item, "name") || "credit";
    const expiresMs = expiresAt ? parseLobsteraiTimestampMs(expiresAt) : NaN;
    const active = !(Number.isFinite(expiresMs) && Date.now() >= expiresMs);
    parsed.push({ group, remaining, expiresAt, active });
    if (active) groupFace.set(group, Math.max(groupFace.get(group) ?? 0, remaining));
    if (expiresAt && active && remaining > 0) expiring.push({ remaining, expiresAt });
  }

  // 顶部数字：`totalCreditsRemaining`（参考实现同口径，不读顶层 totalCredits）
  const topTotal = num(data, "totalCreditsRemaining");
  const balance = topTotal ?? (parsed.length ? parsed.reduce((sum, x) => sum + x.remaining, 0) : null);
  // 面值合计 = 每组「该组面值 × 该组有效包数」（没有面值可推时给 null，不编造）
  let total = null;
  const bucketMap = new Map();
  if (parsed.length) {
    const byGroup = new Map();
    for (const item of parsed) {
      if (!item.active) continue;
      byGroup.set(item.group, (byGroup.get(item.group) ?? 0) + 1);
      let bucket = bucketMap.get(item.group);
      if (!bucket) {
        bucket = { label: item.group, remaining: 0, count: 0, earliestPosMs: NaN, earliestAnyMs: NaN };
        bucketMap.set(item.group, bucket);
      }
      bucket.remaining += item.remaining;
      bucket.count += 1;
      const ms = item.expiresAt ? parseLobsteraiTimestampMs(item.expiresAt) : NaN;
      if (Number.isFinite(ms)) {
        if (!Number.isFinite(bucket.earliestAnyMs) || ms < bucket.earliestAnyMs) bucket.earliestAnyMs = ms;
        if (item.remaining > 0 && (!Number.isFinite(bucket.earliestPosMs) || ms < bucket.earliestPosMs)) {
          bucket.earliestPosMs = ms;
        }
      }
    }
    let sum = 0;
    for (const [group, count] of byGroup) sum += (groupFace.get(group) ?? 0) * count;
    total = sum > 0 ? sum : null;
  }

  const round2 = (n) => Math.round(n * 100) / 100;
  const itemsOut = [...bucketMap.values()].map((b) => {
    const rem = round2(b.remaining);
    const faceTotal = round2((groupFace.get(b.label) ?? 0) * b.count);
    const ms = Number.isFinite(b.earliestPosMs) ? b.earliestPosMs : b.earliestAnyMs;
    return {
      label: b.label,
      remaining: rem,
      total: faceTotal > 0 ? faceTotal : rem,
      count: b.count,
      resetAt: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
    };
  });

  return {
    balance,
    total,
    items: itemsOut,
    /**
     * 会过期的桶（前 5 条最早到期）。
     *
     * ⚠️ 这个字段**当前没有 UI 消费方** —— 额度页读的是
     * `quotas[].grants[].expireAt`（见 web/js/ui.js）。保留它是为了
     * quota-service 的 lobsterai 分支能把「哪些积分快到期」传出去，
     * 由那一层转成 grants 形状；**不要以为它会自己出现在界面上**。
     */
    expiring: expiring.sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt))).slice(0, 5),
    nickname: str(data.user && typeof data.user === "object" ? data.user : data, "nickname"),
    uid: str(data.user && typeof data.user === "object" ? data.user : data, "uid"),
  };
}

const KIMI_FIXED_SAMPLING_FIELDS = ["temperature", "top_p", "n", "presence_penalty", "frequency_penalty"];

/** 对 Kimi 家族做与官方/opencode-lobster-auth 一致的请求体兼容修正。 */
function applyLobsteraiModelCompat(body, modelId) {
  const model = String(modelId || "");
  if (/^kimi-/i.test(model)) {
    for (const field of KIMI_FIXED_SAMPLING_FIELDS) delete body[field];
  }
  if (/^kimi-k3(?:$|[-.])/i.test(model) && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg?.role !== "assistant" || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) continue;
      if (!("reasoning_content" in msg)) msg.reasoning_content = "";
    }
  }
  if (/^kimi-k3$/i.test(model)) {
    delete body.thinking;
    delete body.reasoningEffort;
    body.reasoning_effort = "max";
  }
}

/**
 * 聊天（流式）。
 *
 * ★ 这个端点返回**裸 SSE**，不套 `{code,msg,data}` 信封 —— 与其它四个端点不同。
 *   所以这里不做信封解析，直接把 Response 交回上游处理（与其它渠道的
 *   `callXxxChat` 返回形态一致）。
 *
 * 请求体透传客户端原始 body，仅替换 model、强制 stream:true 并应用 Kimi 兼容修正。
 */
export async function callLobsteraiChat({ token, bodyBuffer, modelId, account, fetchFn }) {
  const cfg = CFG();
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  body.model = modelId;
  body.stream = true;
  applyLobsteraiModelCompat(body, modelId);
  const version = await lobsteraiClientVersion(fetchFn);
  return fetchFn(`${cfg.apiBase}${cfg.endpoints.chat}`, {
    method: "POST",
    headers: lobsteraiHeaders(cfg, token, version),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
}

/** 兜底模型目录（上游不可达时用；2026-08 参考实现实测快照）。 */
export const lobsteraiFallbackModels = [
  { id: "deepseek-v4-flash", name: "deepseek-v4-flash" },
  { id: "deepseek-v4-pro", name: "deepseek-v4-pro" },
  { id: "MiniMax-M3", name: "MiniMax-M3" },
  { id: "MiniMax-M2.7", name: "MiniMax-M2.7" },
  { id: "qwen3.7-max", name: "qwen3.7-max" },
  { id: "qwen3.7-plus", name: "qwen3.7-plus" },
  { id: "qwen3.6-plus", name: "qwen3.6-plus" },
  { id: "qwen3.5-plus-2026-04-20", name: "qwen3.5-plus-2026-04-20" },
  { id: "kimi-k2.7-code", name: "kimi-k2.7-code" },
  { id: "kimi-k2.7-code-highspeed", name: "kimi-k2.7-code-highspeed" },
  { id: "kimi-k2.6", name: "kimi-k2.6" },
  { id: "kimi-k2.5", name: "kimi-k2.5" },
  { id: "doubao-seed-2-1-pro-260628", name: "doubao-seed-2-1-pro-260628" },
  { id: "doubao-seed-2-1-turbo-260628", name: "doubao-seed-2-1-turbo-260628" },
  { id: "doubao-seed-2-0-code-preview-260215", name: "doubao-seed-2-0-code-preview-260215" },
  { id: "glm-5.2", name: "glm-5.2" },
  { id: "glm-5.1", name: "glm-5.1" },
  { id: "glm-5v-turbo", name: "glm-5v-turbo" },
  { id: "glm-5", name: "glm-5" },
];

// ─────────────────────────────────────────────────────────────────────
// 每日签到（2026-11-22 补，原 TODO 项已实现）
//
// 三步链（对齐参考实现 lobsterai-credits.ts / sigin.py:51-67）：
//   ① GET  /api/client-activities/slot?placement=…&clientVersion=…
//   ② GET  /api/client-activities/{activityCode}/context?configRevision=…
//   ③ POST /api/client-activities/{activityCode}/actions/check_in
//
// 为什么必须做：每日登录奖励发 100 积分且**带 expiresAt 会过期**，
// 不签到等于额度只出不进。
//
// 判定顺序刻意把「业务正常状态」与「真失败」分开（照参考实现）：
//   slot 失败 → failed；slotState !== "available" → inactive；
//   context 失败 → failed；claimedToday → already-claimed；
//   actions 不含 check_in → inactive；check_in 失败 → failed；成功 → claimed。
// 这样 UI 才能区分「今天已经领过了」（不用管）与「出错了」（要排查）。
// ─────────────────────────────────────────────────────────────────────

/**
 * 读取响应 JSON 并解析统一信封（兼容 mock 的 res.json() 与真实 Response 的 res.text()）。
 * 失败时保留 HTTP 状态码、业务码与上游可读文案，避免被笼统错误提示吞掉。
 */
async function readLobsteraiJson(res) {
  let json = null;
  if (typeof res?.text === "function") {
    const text = await res.text().catch(() => "");
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        const snippet = text.trim().slice(0, 100).replace(/\s+/g, " ");
        return {
          ok: false,
          status: Number(res?.status) || 0,
          code: -1,
          message: `HTTP ${res.status} 非 JSON 响应${snippet ? `：${snippet}` : ""}`,
        };
      }
    }
  } else if (typeof res?.json === "function") {
    json = await res.json().catch(() => null);
  }
  const envelope = parseLobsteraiEnvelope(json);
  if (!envelope.ok) {
    const status = Number(res?.status) || 0;
    const message = (status >= 400 && envelope.code === -1)
      ? `HTTP ${status}（${envelope.message}）`
      : envelope.message;
    return { ok: false, status, code: envelope.code, message };
  }
  return { ok: true, status: Number(res?.status) || 200, data: envelope.data };
}

/** 内部：查询签到槽位并返回结构化成功/失败，供对外函数与签到主流程复用。 */
async function fetchLobsteraiActivitySlotResult(token, fetchFn, clientVersion = "") {
  const cfg = CFG();
  const version = clientVersion || await lobsteraiClientVersion(fetchFn);
  const query = new URLSearchParams({
    placement: cfg.slotPlacement,
    clientVersion: version,
    containerApiVersion: cfg.slotContainerApiVersion,
    platform: cfg.slotPlatform,
  });
  let res;
  try {
    res = await fetchFn(`${cfg.apiBase}${cfg.endpoints.activitySlot}?${query.toString()}`, {
      method: "GET",
      headers: { ...lobsteraiHeaders(cfg, token, version), Accept: "application/json" },
      signal: AbortSignal.timeout(cfg.requestTimeoutMs || TIMEOUT),
    });
  } catch (err) {
    return { ok: false, status: 0, code: -1, message: err?.message || String(err) };
  }
  const parsed = await readLobsteraiJson(res);
  if (!parsed.ok) return parsed;
  const data = parsed.data;
  // 真实响应把 activityCode / configRevision 放在 data.activity 下（同时兼容顶层回退）
  const activity = (data.activity && typeof data.activity === "object") ? data.activity : {};
  return {
    ok: true,
    slot: {
      slotState: str(data, "slotState"),
      activityCode: str(activity, "activityCode") || str(data, "activityCode"),
      configRevision: Number(activity.configRevision ?? data.configRevision) || 0,
    },
  };
}

/**
 * 查签到槽位。
 * @returns {Promise<{slotState:string, activityCode:string, configRevision:number}|null>}
 */
export async function fetchLobsteraiActivitySlot(token, fetchFn, clientVersion = "") {
  const result = await fetchLobsteraiActivitySlotResult(token, fetchFn, clientVersion);
  return result.ok ? result.slot : null;
}

/** 内部：查询活动上下文并返回结构化成功/失败，保留上游失败原因。 */
async function fetchLobsteraiActivityContextResult(token, slot, fetchFn, clientVersion = "") {
  const cfg = CFG();
  const version = clientVersion || await lobsteraiClientVersion(fetchFn);
  const query = new URLSearchParams({ configRevision: String(slot.configRevision) });
  const url = `${cfg.apiBase}${cfg.endpoints.activityContext}/${encodeURIComponent(slot.activityCode)}/context?${query.toString()}`;
  let res;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { ...lobsteraiHeaders(cfg, token, version), Accept: "application/json" },
      signal: AbortSignal.timeout(cfg.requestTimeoutMs || TIMEOUT),
    });
  } catch (err) {
    return { ok: false, status: 0, code: -1, message: err?.message || String(err) };
  }
  const parsed = await readLobsteraiJson(res);
  if (!parsed.ok) return parsed;
  const data = parsed.data;
  // 真实响应把 claimedToday / rewardCredits 放在 data.state 下（同时兼容顶层回退）
  const state = (data.state && typeof data.state === "object") ? data.state : {};
  const actions = Array.isArray(data.actions) ? data.actions.map((a) => String(a).toLowerCase().trim()) : [];
  const rewardCredits = Number(state.rewardCredits);
  const configRevision = Number(data.configRevision);
  return {
    ok: true,
    context: {
      claimedToday: state.claimedToday === true || data.claimedToday === true,
      actions,
      rewardCredits: Number.isFinite(rewardCredits) && rewardCredits > 0 ? rewardCredits : 0,
      configRevision: Number.isFinite(configRevision) && configRevision >= 0 ? configRevision : slot.configRevision,
    },
  };
}

/**
 * 查活动上下文（是否今天已领、有哪些可用动作）。
 * @returns {Promise<{claimedToday:boolean, actions:string[]}|null>}
 */
export async function fetchLobsteraiActivityContext(token, slot, fetchFn, clientVersion = "") {
  const result = await fetchLobsteraiActivityContextResult(token, slot, fetchFn, clientVersion);
  return result.ok ? result.context : null;
}

/**
 * 领每日签到，返回结构化结果。
 *
 * @returns {Promise<{status:"claimed"|"already"|"inactive"|"failed", credits?:number, message:string}>}
 *   · claimed   —— 领到了（credits 为本次发放量）
 *   · already   —— 今天已领过
 *   · inactive  —— 活动不在可签到状态（未开始/已结束/无资格）
 *   · failed    —— 真出错（要排查）
 */
export async function claimLobsteraiCheckin(token, fetchFn) {
  const cfg = CFG();
  const version = await lobsteraiClientVersion(fetchFn);

  const slotResult = await fetchLobsteraiActivitySlotResult(token, fetchFn, version);
  if (!slotResult.ok) {
    return {
      status: "failed",
      message: slotResult.message ? `活动槽位查询失败：${slotResult.message}` : "活动槽位查询失败",
    };
  }
  const slot = slotResult.slot;
  if (slot.slotState !== "available" || !slot.activityCode) {
    return { status: "inactive", message: `无可用活动（slotState=${slot.slotState || "空"}）` };
  }

  const contextResult = await fetchLobsteraiActivityContextResult(token, slot, fetchFn, version);
  if (!contextResult.ok) {
    return {
      status: "failed",
      message: contextResult.message ? `活动上下文查询失败：${contextResult.message}` : "活动上下文查询失败",
    };
  }
  const context = contextResult.context;
  if (context.claimedToday) return { status: "already", message: "今天已签到" };
  if (!context.actions.includes("check_in")) {
    return { status: "inactive", message: "当前不可签到" };
  }

  const url = `${cfg.apiBase}${cfg.endpoints.activityContext}/${encodeURIComponent(slot.activityCode)}/actions/check_in`;
  let res;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { ...lobsteraiHeaders(cfg, token, version), Accept: "application/json" },
      body: JSON.stringify({
        configRevision: context.configRevision ?? slot.configRevision,
        // 客户端幂等键（对齐 sigin.py:63 的 uuid4）：服务端据此去重。
        idempotencyKey: randomUUID(),
        payload: {},
      }),
      signal: AbortSignal.timeout(cfg.requestTimeoutMs || TIMEOUT),
    });
  } catch (err) {
    return { status: "failed", message: `签到请求失败：${err?.message || err}` };
  }
  const parsed = await readLobsteraiJson(res);
  if (!parsed.ok) {
    // 51104：并发或重复签到时服务端返回「活动奖励已领取」，幂等按已签到处理
    if (parsed.code === 51104) return { status: "already", message: parsed.message || "今天已签到" };
    return { status: "failed", message: parsed.message };
  }

  // 积分字段四级回退：creditsGranted → rewardCredits → credits → context.rewardCredits
  const result = (parsed.data.result && typeof parsed.data.result === "object") ? parsed.data.result : {};
  const rawCredits = Number(
    result.creditsGranted ?? result.rewardCredits ?? result.credits ?? parsed.data.creditsGranted,
  );
  const credits = Number.isFinite(rawCredits) && rawCredits > 0 ? rawCredits : context.rewardCredits;
  return {
    status: "claimed",
    ...(Number.isFinite(credits) && credits > 0 ? { credits } : {}),
    message: Number.isFinite(credits) && credits > 0 ? `签到成功 +${credits} 积分` : "签到成功",
  };
}
