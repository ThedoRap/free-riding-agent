/**
 * Capy（capy.ai）网关通道：会话、设备注册、模型目录、agent 线程回合。
 *
 * ── 协议全景（参考实现 haohaomin/capy2api-go，internal/capy/*，逐字移植）
 *   Capy **不是 chat 接口，是 agent 线程协议**。一次「对话」= 一条 jam（线程）：
 *
 *     Clerk __client cookie ─换─▶ 60s JWT ─▶ /app/* REST
 *     注册设备 → 派生子线程 → 发消息 → 轮询 /events 取 committed 块 → 删线程
 *
 * ── 为什么是 thread 模式（三种模式里唯一免费且不依赖桌面端的）
 *     thread  拿一条设备线程当模板，每请求派生一条子线程，云端跑推理（广告赞助，零额度）
 *     web     项目 + 云机器，**消耗 Capy 额度**
 *     device  设备 daemon 在线（本仓也实现了，用于自举模板线程）
 *   设备线程本身要求设备在线，但它的「子线程」不走这个校验 —— 这是 thread 模式
 *   能脱离桌面端的原因（参考实现 sidethread.go 头注释原话）。
 *
 * ── 凭据：只有一个 —— Clerk 的 `__client` cookie
 *   换票：GET  clerk.capy.ai/v1/client                      找 status=active 的 session
 *         POST clerk.capy.ai/v1/client/sessions/{sid}/tokens  得 60s JWT
 *   之后所有 /app/* 请求带 `Authorization: Bearer <jwt>` + `x-capy-org`。
 *   设备身份不是登录自带的，要单独 POST /app/devices/enroll 注册（纯 HTTP，不需要桌面端）。
 *
 * ── 五个必须保持的事实（改任何一个都会静默坏）
 *   ① JWT 只有 60 秒：按 exp 缓存、剩 20 秒就换；401 换票重试一次
 *   ② **只对 GET 做重试** —— 建线程/发消息不幂等，重放会留孤儿线程
 *   ③ 只认 `kind=assistant && state=committed` 的事件；`thinking` 块永不进正文
 *   ④ usage：输入/缓存取**最后一步**快照，输出**跨步累加**
 *      （多步回合每步都重发上下文，输入也累加会把 44k 算成 132k）
 *   ⑤ 模型只认 FirstParty：ads && auth==="capy" && !byok && pricing 三项全 0
 *      && route.kind==="capy" && !locked && !skipped && unavailable==null
 */

import { randomBytes, randomUUID } from "node:crypto";
import { logWarn } from "./logbuf.js";

// ── 协议常量（照抄参考实现 internal/config/config.go 的默认值）──────────────
export const CAPY = {
  apiBase: "https://api.capy.ai",
  clerkBase: "https://clerk.capy.ai",
  clerkJsVersion: "6.43.0",
  clerkApiVersion: "2026-08-20",
  clientFeatures: "message-edit,visual,ads-models",
  clientSurface: "web",
  clientTimezone: "Asia/Shanghai",
  signInUrl: "https://capy.ai/sign-in",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
};

/** 回合默认参数（参考实现 turn.go / config 默认值） */
export const TURN_DEFAULTS = {
  timeoutMs: 30 * 60_000,  // 回合总超时（30 分钟：容纳超长深度思考）
  pollMs: 700,             // 轮询起点（失败时翻倍，封顶 4s）
  pollMaxMs: 4_000,
  queueTimeoutMs: 30_000,  // 这么久还没开始输出 → 判排队
  maxNativeToolUse: 8,     // 原生工具尝试上限（纯文本策略下它们都会被拒）
  maxSteps: 12,            // 步骤上限，防死循环
  stallMs: 300_000,        // 这么久没有任何进展 → 中止（5 分钟纯静默兜底）
  templateTtlMs: 10 * 60_000,
};

/** 上游结构化错误。status=0 表示传输层失败（DNS/TLS/连接重置）。 */
export class CapyError extends Error {
  constructor(status, message, { tag = "", code = "", retryable = false } = {}) {
    super(message);
    this.name = "CapyError";
    this.status = status;
    this.tag = tag;
    this.code = code;
    this.retryable = retryable;
  }
}

/** 取错误里的上游状态码（非 CapyError 返回 0） */
export function statusOf(err) {
  return err instanceof CapyError ? err.status : 0;
}

// ════════════════════════════════════════════════════════════
// 小工具
// ════════════════════════════════════════════════════════════

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 26 位 ULID —— Capy 线程 id 的格式（`jam_` + ULID）。 */
export function newUlid() {
  const out = new Array(26);
  let now = Date.now();
  for (let i = 9; i >= 0; i -= 1) {
    out[i] = CROCKFORD[now % 32];
    now = Math.floor(now / 32);
  }
  const buf = randomBytes(16);
  for (let i = 0; i < 16; i += 1) out[10 + i] = CROCKFORD[buf[i] % 32];
  return out.join("");
}

export function newJamId() {
  return `jam_${newUlid()}`;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason ?? new Error("aborted")); }, { once: true });
  });
}

/** 解析 JWT 的 exp（秒）。解不出返回 0。 */
export function jwtExp(token) {
  const parts = String(token || "").split(".");
  if (parts.length < 2) return 0;
  const p = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  try {
    const json = Buffer.from(p, "base64").toString("utf8");
    const exp = JSON.parse(json)?.exp;
    return Number(exp) || 0;
  } catch {
    return 0;
  }
}

// ════════════════════════════════════════════════════════════
// Session：换票 + /app/* 请求
// ════════════════════════════════════════════════════════════

/**
 * 一个账号的会话：持有 `__client` cookie，按需换 JWT。
 *
 * @param {object} p
 * @param {string} p.cookie        Clerk `__client` cookie 的值（不含 `__client=` 前缀）
 * @param {Function} p.fetchFn     出网 fetch（本仓约定：注入 directFetch）
 * @param {string} [p.sessionId]   已知的 Clerk session id（可空，自动发现）
 */
export function createCapySession({ cookie, fetchFn, sessionId = "" }) {
  const clientCookie = String(cookie || "").trim();
  let sid = String(sessionId || "").trim();
  let token = "";
  let expAt = 0;   // 毫秒
  let tokenPromise = null;

  const clerkHeaders = () => ({
    cookie: `__client=${clientCookie}`,
    origin: "https://capy.ai",
    "user-agent": CAPY.userAgent,
    accept: "application/json",
  });

function clerkErrorDetail(raw) {
  try {
    const parsed = JSON.parse(raw);
    const first = Array.isArray(parsed?.errors) ? parsed.errors[0] : null;
    const detail = first?.message || first?.code || parsed?.message || "";
    return detail ? String(detail).slice(0, 120) : "";
  } catch {
    return "";
  }
}

/** 发现 active 的 Clerk session id。 */
  async function discoverSession(signal) {
    const u = `${CAPY.clerkBase}/v1/client?_clerk_api_version=${CAPY.clerkApiVersion}&_clerk_js_version=${CAPY.clerkJsVersion}`;
    const res = await fetchFn(u, { method: "GET", headers: clerkHeaders(), signal });
    const raw = await res.text();
    if (res.status !== 200) {
      const detail = clerkErrorDetail(raw);
      throw new CapyError(
        res.status,
        detail ? `查询 Clerk 会话失败（HTTP ${res.status}：${detail}）` : `查询 Clerk 会话失败（HTTP ${res.status}）`,
        { body: raw.slice(0, 200) },
      );
    }
    let out;
    try { out = JSON.parse(raw); } catch {
      throw new CapyError(502, "解析 Clerk 会话失败");
    }
    const sessions = out?.response?.sessions;
    if (!Array.isArray(sessions)) throw new CapyError(502, "Clerk 会话响应形态无法识别");
    const active = sessions.find((s) => s?.status === "active" && s?.id);
    if (!active) {
      // Clerk 在未登录时也会下发匿名 __client —— 拿到 cookie 不等于登录成功
      throw new CapyError(401, "Cookie 中没有活跃的 Clerk 会话：请先在浏览器里完成 Capy 登录");
    }
    sid = String(active.id);
    return sid;
  }

  /** 换票：并发调用共用同一个 Promise，避免同一秒打多次 Clerk。 */
  function refreshToken(signal) {
    if (tokenPromise) return tokenPromise;
    tokenPromise = (async () => {
      if (!clientCookie) throw new CapyError(401, "账号缺少 __client cookie，请重新登录");
      if (!sid) await discoverSession(signal);
      const u = `${CAPY.clerkBase}/v1/client/sessions/${encodeURIComponent(sid)}/tokens?_clerk_js_version=${CAPY.clerkJsVersion}`;
      const res = await fetchFn(u, { method: "POST", headers: clerkHeaders(), signal });
      const raw = await res.text();
      if (res.status !== 200) {
        const detail = clerkErrorDetail(raw);
        throw new CapyError(
          res.status,
          detail ? `Clerk 会话不可用（HTTP ${res.status}：${detail}）` : "Clerk 会话不可用（cookie 过期或已登出）",
        );
      }
      let out;
      try { out = JSON.parse(raw); } catch { out = null; }
      if (!out?.jwt) throw new CapyError(502, "Clerk 未返回 jwt");
      token = out.jwt;
      const expSec = jwtExp(token);
      expAt = expSec ? expSec * 1000 : Date.now() + 50_000;
      return token;
    })().finally(() => { tokenPromise = null; });
    return tokenPromise;
  }

  /** 有效 JWT；剩不到 20 秒就换新。 */
  async function getToken(signal) {
    if (token && expAt - Date.now() > 20_000) return token;
    return refreshToken(signal);
  }

  /** 丢弃缓存的 JWT（上游 401 时调用）。 */
  function invalidate() {
    token = "";
    expAt = 0;
  }

  /**
   * 发一次 /app/* 请求。
   *
   * ★ 只对 GET 做重试（网络抖动退避一次、5xx 退避一次）：建线程/发消息不幂等，
   *   重放会留下孤儿线程。401 的「换票重试」对所有方法都做 —— 那是鉴权层的事，
   *   重放同一个请求不会产生第二个副作用（请求体完全相同，上游按 requestId 去重）。
   */
  async function doRequest(method, path, { org = "", body, signal, _retryAuth = true, _retryNet = true } = {}) {
    if (!path.startsWith("/app/")) throw new Error(`只允许 /app/ 路径，收到 ${path}`);
    const jwt = await getToken(signal);
    const headers = {
      authorization: `Bearer ${jwt}`,
      origin: "https://capy.ai",
      referer: "https://capy.ai/",
      "user-agent": CAPY.userAgent,
      accept: "application/json",
      "x-capy-client-features": CAPY.clientFeatures,
      "x-capy-client-surface": CAPY.clientSurface,
      "x-capy-client-timezone": CAPY.clientTimezone,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (org) headers["x-capy-org"] = org;

    let res;
    try {
      res = await fetchFn(`${CAPY.apiBase}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (err) {
      const idempotent = method === "GET" || method === "HEAD";
      if (idempotent && _retryNet && !signal?.aborted) {
        await sleep(300, signal);
        return doRequest(method, path, { org, body, signal, _retryAuth, _retryNet: false });
      }
      throw new CapyError(0, `上游请求失败：${err?.message || err}`);
    }

    if (res.status === 401 && _retryAuth) {
      // JWT 可能刚好过期（只有 60 秒）：换票重试一次
      await res.text().catch(() => {});
      invalidate();
      return doRequest(method, path, { org, body, signal, _retryAuth: false, _retryNet });
    }
    const raw = await res.text();
    if (res.status >= 500 && (method === "GET" || method === "HEAD") && _retryNet && !signal?.aborted) {
      await sleep(500, signal);
      return doRequest(method, path, { org, body, signal, _retryAuth, _retryNet: false });
    }
    if (res.status < 200 || res.status >= 300) {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* 非 JSON 错误体 */ }
      throw new CapyError(res.status, parsed?.message || `HTTP ${res.status}（${method} ${path}）`, {
        tag: parsed?._tag || "",
        body: raw.slice(0, 200),
      });
    }
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      throw new CapyError(res.status, "上游响应不是预期 JSON");
    }
  }

  return { cookie: clientCookie, token: getToken, invalidate, do: doRequest, sessionId: () => sid };
}

// ════════════════════════════════════════════════════════════
// 端点：身份 / 组织 / 模型 / 设备
// ════════════════════════════════════════════════════════════

/** 兼容数组与 {items:[...]} 两种返回形态。 */
function asList(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.items)) return raw.items;
  throw new CapyError(502, "响应形态无法识别（既不是数组也没有 items）");
}

export async function capyMe(session, signal) {
  return session.do("GET", "/app/me", { signal });
}

export async function capyOrganizations(session, signal) {
  const raw = await session.do("GET", "/app/organizations", { signal });
  const items = asList(raw);
  const out = [];
  for (const m of items) {
    if (!m || typeof m !== "object") continue;
    out.push({
      id: String(m.id || ""),
      name: String(m.name || ""),
      defaultProjectId: String(m.defaultProjectId || ""),
    });
  }
  return out;
}

/**
 * 判断是否为当前账号可用的、零消耗（Free 或 Free with ads）的 Capy 一方免费模型（参考实现 Model.FirstParty）。
 *
 * 逐条保留严格守卫 —— 少一条就会把付费模型当成免费的暴露出去，调用时直接扣用户额度。
 * ★ 2026-11-28：不限制 `m.ads === true` —— 上游既有「Free with ads」(ads: true)，
 *   也有纯免费模型（如 `particle/particle-1`，ads: null，auth:"capy" + pricing 全 0 + route.kind:"capy"）。
 */
export function isFirstPartyModel(m) {
  if (!m || typeof m !== "object") return false;
  if (m.auth !== "capy" || m.byok) return false;
  if (m.unavailable != null) return false;
  const r = m.route;
  if (!r || r.kind !== "capy" || r.locked || r.skipped != null) return false;
  for (const key of ["input", "output", "cacheRead"]) {
    if (typeof m.pricing?.[key] !== "number" || m.pricing[key] !== 0) return false;
  }
  if (typeof m.pricing?.cacheWrite === "number" && m.pricing.cacheWrite !== 0) return false;
  return true;
}

/** 拉模型目录。`freeOnly=false` 时返回全部（面板展示用）。 */
export async function capyModels(session, org, { freeOnly = true, signal } = {}) {
  const path = `/app/models${org ? `?orgId=${encodeURIComponent(org)}` : ""}`;
  const raw = await session.do("GET", path, { org, signal });
  const items = asList(raw);
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (freeOnly && !isFirstPartyModel(item)) continue;
    out.push(item);
  }
  return out;
}

/**
 * 注册一台设备，返回 deviceId 与设备令牌（`capyd_…`）。
 *
 * ★ 这是 thread 模式能脱离桌面端的关键：设备身份是**纯 HTTP 注册**得来的，
 *   不需要装过 Capy 桌面端。注册后网关用这个令牌连设备隧道扮演设备（见 capy-device.js）。
 */
export async function capyEnrollDevice(
  session,
  { name = "freeload-gateway", hostname = "", os = "darwin", arch = "arm64", org = "", machineId = "", signal } = {},
) {
  const effectiveMachineId = String(machineId || "").trim() || randomUUID();
  const raw = await session.do("POST", "/app/devices/enroll", {
    org: org || undefined,
    body: { name, hostname, os, arch, machineId: effectiveMachineId, heldOrgIds: [], deviceIds: [] },
    signal,
  });
  const first = Array.isArray(raw) ? raw[0] : null;
  if (!first?.token || !first?.device?.id) {
    throw new CapyError(502, "注册设备失败：上游没有返回设备凭据");
  }
  return {
    orgId: String(first.orgId || ""),
    deviceId: String(first.device.id),
    machineId: String(first.device.machineId || ""),
    token: String(first.token),
  };
}

// ════════════════════════════════════════════════════════════
// 端点：线程（jam）
// ════════════════════════════════════════════════════════════

export async function listJams(session, org, { limit = 50, signal } = {}) {
  const raw = await session.do("GET", `/app/orgs/${encodeURIComponent(org)}/jams?limit=${limit}`, { org, signal });
  const items = asList(raw);
  const out = [];
  for (const m of items) {
    if (!m || typeof m !== "object") continue;
    out.push({
      id: String(m.id || ""),
      title: String(m.title || ""),
      parentJamId: String(m.parentJamId || ""),
      archived: m.archived === true,
      primaryMachineKind: String(m.primaryMachine?.kind || ""),
    });
  }
  return out;
}

const templateCache = new Map();   // org → { id, at }

/**
 * 找一条可复用的设备线程当模板（参考实现 EnsureTemplateJam）。
 *
 * ★ 前置条件的来源：thread 模式派生子线程需要一条**根**线程（非子线程）且
 *   `primaryMachine.kind === "device"`。账号里一条都没有时抛错 —— 调用方
 *   （capy-daemon-service）负责先用 device 模式建一条（自举）。
 */
export async function ensureTemplateJam(session, org, { preferred = "", signal } = {}) {
  if (preferred) return String(preferred).trim();
  const cached = templateCache.get(org);
  if (cached?.id && Date.now() - cached.at < TURN_DEFAULTS.templateTtlMs) return cached.id;

  const jams = await listJams(session, org, { limit: 50, signal });
  let fallback = "";
  for (const j of jams) {
    if (j.archived || !j.id || j.parentJamId) continue;   // 子线程不当模板
    if (j.primaryMachineKind === "device") {
      templateCache.set(org, { id: j.id, at: Date.now() });
      return j.id;
    }
    if (!fallback) fallback = j.id;
  }
  if (!fallback) {
    throw new CapyError(0, "账号里没有可复用的设备线程：请确认设备守护进程已在线并完成自举", { code: "no_template_jam" });
  }
  templateCache.set(org, { id: fallback, at: Date.now() });
  return fallback;
}

/** 让缓存的模板失效（自举新建了根线程后调用，或模板被删时）。 */
export function invalidateTemplate(org = "") {
  if (org) templateCache.delete(org);
  else templateCache.clear();
}

/** 在模板线程下派生一条子线程。 */
export async function createSideThread(session, org, parentJam, signal) {
  const out = await session.do("POST", `/app/orgs/${encodeURIComponent(org)}/jams/${encodeURIComponent(parentJam)}/side-threads`, {
    org, body: { requestId: randomUUID() }, signal,
  });
  if (!out?.id) throw new CapyError(502, "上游没有返回子线程 id");
  return String(out.id);
}

/**
 * 设备线程的工作区根（daemon 在 hello 里声明的 worktreeBase，见 capy-daemon-service）。
 * 两处必须是同一个值：daemon 声明 `/workspace`，线程就建在它下面。
 */
export const DEVICE_WORKSPACE_ROOT = "/workspace";

/**
 * 建一条设备线程（用于自举模板）。device 模式要求设备在线 ——
 * 所以调用前必须确认 daemon 已经 ready。
 *
 * ★ workspace.root 不能为空（2026-11-24 审查 P1-6）：参考 turn.go:148-149 在 device 模式下
 *   恒为 `filepath.Join(WorkspaceRoot, jamID)`。第一版发 `""` —— 上游或设备侧可能拒绝。
 *   本仓的 daemon 是纯文本策略、不真读写文件，所以这个路径只是一个**名字**，
 *   但名字得像样：`/workspace/<jamId>`。
 */
export async function createDeviceJam(session, org, { deviceId, model, message, title = "freeload-gateway", signal, workspaceRoot = DEVICE_WORKSPACE_ROOT }) {
  const jamId = newJamId();
  const body = {
    jamId,
    requestId: randomUUID(),
    title,
    message,
    model: { modelId: model },
    device: {
      deviceId,
      workspace: { kind: "worktree", root: `${workspaceRoot.replace(/\/$/, "")}/${jamId}`, repos: [], startFromOrigin: false },
    },
  };
  const out = await session.do("POST", `/app/orgs/${encodeURIComponent(org)}/jams`, { org, body, signal });
  return out?.id ? String(out.id) : jamId;
}

/** 向线程发一条用户消息（delivery=interrupt 立即开跑）。 */
export async function sendPrompt(session, org, jamId, { text, model = "", reasoning = "", signal }) {
  const body = {
    requestId: randomUUID(),
    text,
    files: [],
    delivery: "interrupt",
    clientKey: randomUUID(),
    clientId: "freeload-bridge",
    mentions: [],
    clientFeatures: ["message-edit", "visual", "ads-models"],
  };
  if (model) {
    body.model = { modelId: model };
    if (reasoning) body.model.reasoningMode = reasoning;
  }
  return session.do("POST", `/app/orgs/${encodeURIComponent(org)}/jams/${encodeURIComponent(jamId)}/message`, { org, body, signal });
}

export async function getJam(session, org, jamId, signal) {
  return session.do("GET", `/app/orgs/${encodeURIComponent(org)}/jams/${encodeURIComponent(jamId)}`, { org, signal });
}

/** 读一页事件；cursor 非空时继续翻页。 */
export async function capyEvents(session, org, jamId, { cursor = "", signal } = {}) {
  const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return session.do("GET", `/app/orgs/${encodeURIComponent(org)}/jams/${encodeURIComponent(jamId)}/events${q}`, { org, signal });
}

/** 拉完整事件列表（跟随 cursor，最多 50 页）。cursor 不前进时立刻停，防死循环。 */
export async function allEvents(session, org, jamId, signal) {
  const all = [];
  let cursor = "";
  for (let i = 0; i < 50; i += 1) {
    const page = await capyEvents(session, org, jamId, { cursor, signal });
    if (Array.isArray(page?.items)) all.push(...page.items);
    const next = page?.cursor;
    if (!next || next === cursor) return all;
    cursor = next;
  }
  return all;
}

export async function deleteJams(session, org, ids, signal) {
  if (!ids?.length) return [];
  const out = await session.do("POST", `/app/orgs/${encodeURIComponent(org)}/jams/delete`, {
    org, body: { jamIds: ids }, signal,
  });
  return Array.isArray(out?.outcomes) ? out.outcomes : [];
}

export async function interruptJam(session, org, jamId, signal) {
  return session.do("POST", `/app/orgs/${encodeURIComponent(org)}/jams/${encodeURIComponent(jamId)}/interrupt`, {
    org, body: {}, signal,
  });
}

// ════════════════════════════════════════════════════════════
// 事件解析（纯函数，单测覆盖）
// ════════════════════════════════════════════════════════════

/** 从事件列表里取第一个上游错误（kind=error）。没有返回 null。 */
export function eventError(events) {
  for (const ev of events || []) {
    if (ev?.kind !== "error") continue;
    return {
      code: String(ev.payload?.code || "upstream_error"),
      message: String(ev.payload?.message || ""),
      retryable: ev.payload?.retryable === true,
    };
  }
  return null;
}

function num(m, keys) {
  for (const k of keys) {
    const v = m?.[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return 0;
}

/** 兼容实时事件与 REST 事件的字段命名差异。 */
export function usageFromMap(m) {
  return {
    inputTokens: num(m, ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]),
    outputTokens: num(m, ["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]),
    cacheReadTokens: num(m, ["cacheReadTokens", "cacheReadInputTokens", "cache_read_tokens"]),
    cacheWriteTokens: num(m, ["cacheWriteTokens", "cacheWriteInputTokens", "cache_write_tokens"]),
    reasoningTokens: num(m, ["reasoningTokens", "reasoning_tokens"]),
  };
}

const emptyUsage = () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });

/** 本轮开始之后（留 1.5s 余量吸收时钟偏差）的 assistant 事件数。 */
export function countAssistantSince(events, sinceMs) {
  let n = 0;
  for (const ev of events || []) {
    if (ev?.kind !== "assistant") continue;
    const t = Date.parse(ev.createdAt);
    if (Number.isFinite(t) && t < sinceMs) continue;
    n += 1;
  }
  return n;
}

/** 本轮 agent 自己发起的原生工具调用数（read/bash/write/edit/glob/grep）。 */
export function countNativeToolUse(events, sinceMs) {
  let n = 0;
  for (const ev of events || []) {
    if (ev?.kind !== "assistant" || !ev.payload) continue;
    const t = Date.parse(ev.createdAt);
    if (Number.isFinite(t) && t < sinceMs) continue;
    for (const b of ev.payload.blocks || []) {
      if (b?.type !== "tool_use" || b.toolName === "message_user") continue;
      if (["read", "bash", "write", "edit", "glob", "grep"].includes(b.toolName)) n += 1;
    }
  }
  return n;
}

/** 事件时间戳过滤：只留 sinceMs 之后（减 1.5s 余量）的 assistant 事件。 */
export function filterSince(events, sinceMs) {
  if (!sinceMs) return events || [];
  const cutoff = sinceMs - 1500;
  return (events || []).filter((ev) => {
    if (ev?.kind !== "assistant") return false;
    const t = Date.parse(ev.createdAt);
    return !(Number.isFinite(t) && t < cutoff);
  });
}

/**
 * 从事件列表里取出最终回答（参考实现 ExtractAnswer）。
 *
 * 规则：只看 state=committed 的 assistant 事件；平台把最终答复放在
 * `message_user` 工具调用（state=final）里时优先用它，否则拼接 text 块。
 * thinking 块永不进入回答。
 *
 * usage：输入/缓存取最后一步快照，输出跨步累加（见文件头第④条）。
 *
 * @returns {{text:string, usage:object, stopReason:string, steps:number, ok:boolean, reasoning:string}}
 */
export function extractAnswer(events) {
  const usage = emptyUsage();
  let hasLastStep = false;
  let outSum = 0;
  let reasoningSum = 0;
  let steps = 0;
  let answer = "";
  let stop = "";
  const texts = [];
  const reasoning = [];

  for (const ev of events || []) {
    if (ev?.kind !== "assistant" || ev.state !== "committed" || !ev.payload) continue;
    steps += 1;
    const u = ev.payload.usage;
    if (u) {
      const norm = usageFromMap(u);
      // 输入/缓存取「最后一步」：多步回合里每步都会重发上下文
      usage.inputTokens = norm.inputTokens;
      usage.cacheReadTokens = norm.cacheReadTokens;
      usage.cacheWriteTokens = norm.cacheWriteTokens;
      hasLastStep = true;
      outSum += norm.outputTokens;
      reasoningSum += norm.reasoningTokens;
    }
    const parts = [];
    for (const b of ev.payload.blocks || []) {
      if (!b) continue;
      if (b.type === "text" && String(b.text || "").trim()) parts.push(b.text);
      if (b.type === "thinking" && String(b.text || "").trim()) reasoning.push(b.text);
      if (b.type === "tool_use" && b.toolName === "message_user" && b.args) {
        const state = String(b.args.state || "");
        if ((state === "" || state === "final") && String(b.args.text || "").trim()) {
          answer = b.args.text;
        }
      }
    }
    if (parts.length) texts.push(parts.join(""));
    if (ev.payload.stopReason) stop = String(ev.payload.stopReason);
  }

  if (!answer && texts.length) answer = texts[texts.length - 1];
  if (hasLastStep) {
    usage.outputTokens = outSum;
    usage.reasoningTokens = reasoningSum;
  }
  const ok = String(answer).trim() !== "";
  if (ok && answer && stop === "tool_use") stop = "stop";
  return { text: answer, usage, stopReason: stop, steps, ok, reasoning: reasoning.join("\n\n") };
}

/** 原始事件列表的轻量进度签名（覆盖 streaming 增长、message 状态变更、tool_result 等）。 */
export function eventsProgressSig(rawEvents) {
  let blockLen = 0;
  const states = [];
  for (const ev of rawEvents || []) {
    if (!ev || typeof ev !== "object") continue;
    states.push(`${ev.id || ""}:${ev.kind || ""}:${ev.state || ""}`);
    if (typeof ev.payload?.text === "string") blockLen += ev.payload.text.length;
    for (const b of ev.payload?.blocks || []) {
      if (!b) continue;
      if (typeof b.text === "string") blockLen += b.text.length;
      if (b.args) blockLen += JSON.stringify(b.args).length;
    }
  }
  return `${states.length}|${blockLen}|${states.join(",")}`;
}

/** 回合确认已结束但 extractAnswer 无结果时，兜底取最后一条 committed 的 message_user 文本。 */
export function extractFallbackMessageUser(events) {
  let fallback = "";
  for (const ev of events || []) {
    if (ev?.kind !== "assistant" || ev.state !== "committed" || !ev.payload) continue;
    for (const b of ev.payload.blocks || []) {
      if (b?.type === "tool_use" && b.toolName === "message_user" && b.args && String(b.args.text || "").trim()) {
        fallback = String(b.args.text);
      }
    }
  }
  return fallback;
}

/** 取最后一步的上下文构成 / 真实上游模型 / 路由。 */
export function lastStepMeta(events) {
  let contextTokens = null;
  let providerModel = "";
  let route = null;
  for (const ev of events || []) {
    if (ev?.kind !== "assistant" || !ev.payload) continue;
    if (ev.payload.contextTokens) contextTokens = ev.payload.contextTokens;
    if (ev.payload.model?.providerModelId) providerModel = String(ev.payload.model.providerModelId);
    if (ev.payload.route) route = ev.payload.route;
  }
  return { contextTokens, providerModel, route };
}

// ════════════════════════════════════════════════════════════
// 回合：派生子线程 → 发消息 → 轮询 → 清理
// ════════════════════════════════════════════════════════════

/**
 * 跑一个完整回合（thread 模式）。每个请求一条子线程，结束即删。
 *
 * @param {object} session createCapySession 返回的会话
 * @param {string} org     组织 id
 * @param {object} opts
 * @param {string} opts.prompt       本轮完整 prompt（已折叠）
 * @param {string} opts.model        模型 id
 * @param {string} [opts.reasoning]  推理档位
 * @param {string} [opts.templateJam] 指定模板线程（缺省自动找）
 * @param {number} [opts.timeoutMs]  回合总超时（缺省 TURN_DEFAULTS.timeoutMs）
 * @param {number} [opts.pollMs]     轮询起点（缺省 TURN_DEFAULTS.pollMs）
 * @param {number} [opts.queueTimeoutMs] 排队判定窗口（缺省 TURN_DEFAULTS.queueTimeoutMs）
 * @param {number} [opts.stallMs]    停滞判定窗口（缺省 TURN_DEFAULTS.stallMs）
 * @param {Function} [opts.onDelta]  文本增量回调（realtime 通道给；签名 (text) => void）
 * @param {Function} [opts.onReason] 思考增量回调
 * @param {Function} [opts.openRealtime] 可选：`(jamId) => { close():void }`，由调用方注入 realtime 订阅
 * @param {AbortSignal} [opts.signal]
 */
export async function runTurn(session, org, opts) {
  const prompt = String(opts.prompt || "").trim();
  if (!prompt) throw new CapyError(0, "prompt 为空");
  const model = String(opts.model || "").trim();
  if (!model) throw new CapyError(0, "model 为空");
  const signal = opts.signal;
  const timeoutMs = opts.timeoutMs || TURN_DEFAULTS.timeoutMs;
  const pollBase = opts.pollMs || TURN_DEFAULTS.pollMs;
  const queueTimeoutMs = opts.queueTimeoutMs || TURN_DEFAULTS.queueTimeoutMs;
  const stallMs = opts.stallMs || TURN_DEFAULTS.stallMs;

  const deadline = Date.now() + timeoutMs;
  const parent = await ensureTemplateJam(session, org, { preferred: opts.templateJam, signal });
  const jamId = await createSideThread(session, org, parent, signal);

  /** 清理：打断 + 删线程。失败只记日志 —— 主结果已经有了就不该被清理拖垮。 */
  const cleanup = async () => {
    const cleanupSignal = AbortSignal.timeout(20_000);
    try { await interruptJam(session, org, jamId, cleanupSignal); } catch { /* 线程可能已结束 */ }
    try { await deleteJams(session, org, [jamId], AbortSignal.timeout(20_000)); } catch (err) {
      logWarn("capy", `删除线程失败（${jamId}）：${err?.message || err}`);
    }
  };

  let rt = null;
  try {
    await sendPrompt(session, org, jamId, { text: prompt, model, reasoning: opts.reasoning || "", signal });
    const turnStarted = Date.now();

    if (opts.openRealtime) {
      try {
        rt = await opts.openRealtime(jamId);
      } catch (err) {
        // realtime 只是加速首字/测速；失败退回纯轮询
        logWarn("capy", `realtime 订阅失败，退回轮询：${err?.message || err}`);
      }
    }

    let interval = pollBase;
    let lastProgress = Date.now();
    let lastEventSig = "";
    let lastChars = -1;
    let lastLlmEvents = -1;
    let lastHintEvents = -1;
    let jamChecks = 0;
    let lastJamStatus = "";
    let checkedAfterRunEnd = false;
    let endedPolls = 0;
    let polls = 0;

    const buildResult = (extracted, events) => {
      const meta = lastStepMeta(events);
      const rtSnap = rt?.snapshot?.() || null;
      const reasoning = extracted.reasoning || rtSnap?.reasoning || "";
      return {
        jamId,
        text: extracted.text,
        reasoning,
        usage: extracted.usage,
        // realtime 的 step-finish 带更全的 usage（含 cache write）
        realtimeUsage: rtSnap?.usage || null,
        stopReason: extracted.stopReason,
        steps: extracted.steps,
        providerModel: meta.providerModel,
        route: meta.route,
        contextTokens: meta.contextTokens,
        polls,
        ttftMs: rtSnap?.ttftMs ?? null,
        transport: rtSnap?.sawDelta ? "realtime" : "poll",
      };
    };

    for (;;) {
      if (Date.now() > deadline) throw new CapyError(504, `上游回合超时（${Math.round(timeoutMs / 1000)}s）`, { code: "turn_timeout" });
      await sleep(interval, signal);

      polls += 1;
      let rawEvents;
      try {
        rawEvents = await allEvents(session, org, jamId, signal);
      } catch (err) {
        if (statusOf(err) === 404) throw new CapyError(502, "线程已被上游回收", { code: "jam_gone" });
        interval = Math.min(interval * 2, TURN_DEFAULTS.pollMaxMs);
        continue;
      }
      /**
       * ★ 上游错误必须查**完整**事件，不能用时间过滤后的（2026-11-24 e2e 测试抓到）。
       *   原来这里是 `events = filterSince(events, turnStarted)` —— 而 filterSince 只保留
       *   kind==="assistant"，`kind:"error"` 被直接滤掉 → 下面的 eventError 永远看不到
       *   上游的 insufficient_credits / 风控等错误 → 一直空轮询到 360s 总超时才报错。
       *   参考实现 turn.go:323 的 `EventError(events)` 用的就是**过滤前**的 events，
       *   只有 `ExtractAnswerSince` 才做时间过滤。照抄这个顺序。
       */
      const pause = eventError(rawEvents);
      if (pause) throw new CapyError(409, pause.message || pause.code, { code: pause.code, retryable: pause.retryable });
      const events = filterSince(rawEvents, turnStarted);

      const chars = rt?.chars?.() ?? -1;
      const rtSnapNow = rt?.snapshot?.() || null;
      const llmEvents = rtSnapNow?.llmEvents ?? -1;
      const hintEvents = rtSnapNow?.hintEvents ?? -1;
      const rtOpen = rtSnapNow?.open === true;
      const eventSig = eventsProgressSig(rawEvents);
      /**
       * 进度：原始事件签名（含 streaming 增长 / message / tool_result）、正文 chars、
       * realtime 的 llmEvents（含 reasoning-delta / turn-start）与 hintEvents
       * 任一变化都算「上游还在干活」。
       */
      if (eventSig !== lastEventSig || chars !== lastChars || llmEvents !== lastLlmEvents || hintEvents !== lastHintEvents) {
        lastEventSig = eventSig;
        lastChars = chars;
        lastLlmEvents = llmEvents;
        lastHintEvents = hintEvents;
        lastProgress = Date.now();
      } else if (Date.now() - lastProgress > stallMs) {
        throw new CapyError(
          504,
          `回合 ${Math.round(stallMs / 1000)} 秒没有任何进展（rt=${rtOpen ? "open" : "closed"}, events=${events.length}, llm=${llmEvents}）`,
          { code: "turn_stalled" },
        );
      }

      /**
       * ── 排队判定的三个口径（2026-11-28 capyq；有意偏离参考实现 turn.go:335）
       *
       * ① 为什么思考增量算「已开始输出」：参考实现只把正文（chars）和 committed
       *    assistant 事件当输出证据，于是「模型正在思考」和「上游还在排队」在
       *    runTurn 眼里完全一样。但 reasoning-delta 是**上游已经开跑**的直接证据 ——
       *    用户看到的 41s 请求、11s 首字，那 11s 就是思考增量在流。只要收到过任何
       *    llm-event（llmEvents > 0），就不是排队，必须继续等。
       * ② 为什么只有 realtime open 时才判排队：realtime 没传 / 没连上 / 已断开时，
       *    我们**看不见**上游是否在思考，也就没有「零证据」可言。此时下排队结论是
       *    在猜（且猜错会中断一个正在思考的回合）。跳过排队判定，交给停滞判定
       *    （stallMs）与回合总超时（timeoutMs）兜底 —— 那两个是「时间到」而不是
       *    「看着像排队」。
       * ③ 与参考实现的差异是有意的：turn.go:335 只数正文；这里只偏离「排队/停滞」
       *    两个判定的口径，协议字段、事件形状、usage 口径一律照旧，不要「对齐」回去。
       */
      const produced = chars > 0 || llmEvents > 0 || countAssistantSince(events, turnStarted) > 0;
      if (!produced && rtOpen && Date.now() - turnStarted > queueTimeoutMs) {
        throw new CapyError(429, "上游排队中：迟迟没有开始输出，稍后重试", { code: "upstream_queued" });
      }
      const native = countNativeToolUse(events, turnStarted);
      if (native > TURN_DEFAULTS.maxNativeToolUse) {
        throw new CapyError(502, `纯文本模式下无法读取文件/执行命令（已拦截 ${native} 次工具尝试）`, { code: "native_tool_blocked" });
      }
      /**
       * 步数上限（参考 turn.go:347 `countToolSteps(...) > maxSteps`）。
       * ★ 2026-11-24 审查 P1-4：第一版多写了一个 `events.length > maxSteps*3` 的前置条件 ——
       *   而 events 已经被 filterSince 过滤成只剩 assistant 事件，length ≈ assistant 数，
       *   于是要同时 >36 且 >12 才触发，实际阈值从 12 放宽到了 36（防死循环闸门松 3 倍），
       *   错误文案里的「>12」还与行为不符。去掉自创条件，回到参考实现的口径。
       */
      if (countAssistantSince(events, turnStarted) > TURN_DEFAULTS.maxSteps) {
        throw new CapyError(502, `工具调用轮次超限（>${TURN_DEFAULTS.maxSteps}），已中止`, { code: "too_many_steps" });
      }

      const extracted = extractAnswer(events);
      if (extracted.ok) {
        return buildResult(extracted, events);
      }

      jamChecks += 1;
      const shouldCheckJam = jamChecks % 3 === 0 || (rtSnapNow?.runEnded === true && !checkedAfterRunEnd);
      if (shouldCheckJam) {
        if (rtSnapNow?.runEnded === true) checkedAfterRunEnd = true;
        const jam = await getJam(session, org, jamId, signal).catch(() => null);
        const st = String(jam?.runStatus || "").toLowerCase();
        if (st) lastJamStatus = st;
        if (st === "error" || st === "cancelled" || st === "failed") {
          throw new CapyError(502, `上游回合状态异常：${jam.runStatus}`, { code: "turn_failed" });
        }
      }

      if (lastJamStatus === "working") {
        endedPolls = 0;
      } else {
        const messageAnswered = rawEvents.some((e) => e?.kind === "message" && e?.state === "answered");
        const turnDoneSignal = rtSnapNow?.runEnded === true || (lastJamStatus === "idle" && messageAnswered);
        if (turnDoneSignal) {
          endedPolls += 1;
          if (endedPolls >= 2) {
            const fallback = extractFallbackMessageUser(events);
            if (fallback) {
              return buildResult({ ...extracted, ok: true, text: fallback }, events);
            }
            throw new CapyError(502, "上游回合已结束但未返回有效正文", { code: "empty_turn" });
          }
        }
      }
      interval = pollBase;
    }
  } finally {
    rt?.close?.();
    await cleanup();
  }
}
