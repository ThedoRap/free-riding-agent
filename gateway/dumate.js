import { createHash, randomUUID } from "node:crypto";
import { directFetch, fetchWithHeadersTimeout } from "../net/direct-fetch.js";
import { extractTaskPoints } from "../util/reward.js";
import { normalizeBaiduCookie, baiduCookieHeaderForUrl } from "./baidu-cookie.js";
import { logInfo } from "./logbuf.js";

/**
 * 百度搭子（DuMate）网页凭证通道。
 *
 * - Cookie（含 BDUSS）→ GET https://dumate.baidu.com/api/dumate/app/token/get
 *   （2026-10 逆向 DuMate.exe 桌面端确认：H5 已迁至 dumate.baidu.com，
 *   www.dumate.cn 301 跳转新域；token 端点两域同后端。旧域留作回落。）
 * - Bearer token → POST https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions
 * - 积分/签到：dumate.baidu.com/api/dumate/points/*
 *
 * Cookie 与 token 都只在本进程缓存，不落 additional 明文。
 */

const WEB_BASE = "https://dumate.baidu.com";
/** 旧域名（301 → 新域）：token/get 在新域异常时回落，防新域 cookie 域不一致。 */
const WEB_BASE_FALLBACK = "https://www.dumate.cn";
const GATEWAY_BASE = "https://dumate-svc.baidu.com/gateway/apis/v1";
const TOKEN_TTL_MS = 50 * 60 * 1000;
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

const tokenCache = new Map();

function cookieKey(cookie) {
  return createHash("sha256").update(String(cookie)).digest("hex");
}

function webHeaders(cookie, extra = {}, base = WEB_BASE) {
  return {
    Cookie: baiduCookieHeaderForUrl(cookie, base),
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "X-Dumate-Client-Type": "web",
    Referer: `${WEB_BASE}/app`,
    Origin: WEB_BASE,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    ...extra,
  };
}

/**
 * 社区写法 → 上游真实路由名。
 *
 * ── 为什么需要
 *   上游只认**压缩拼写**（deepseek-v41-flash / glm-53 / qwen38-flash / kimi-k31），
 *   点号形式（deepseek-v4.1 / glm-5.3 / kimi-k3.1-pro / qwen-3.8-flash）一律
 *   404「model does not exist」。用户按文档/社区习惯填名是常态，与其让他撞 404，
 *   不如在网关层做一次映射。
 *
 * ── 为什么放网关层而不是只靠目录
 *   目录里的别名条目（models/catalog/dumate.js 末尾）是为了让 resolveModel 放行
 *   （不在目录里的裸 id 直接被判 404，根本到不了这里）；这一层是**第二道**，
 *   保证即便将来有人从别处（手动分组、直连 model 字段）把点号名送进来也不出错。
 *
 * ── 维护
 *   只登记「上游确实不存在、但用户会写」的形态。真实 id 不在此表，映射后原样透传。
 */
const MODEL_ALIASES = Object.freeze({
  "deepseek-v4.1": "deepseek-v4-pro",
  "deepseek-v4.1-flash": "deepseek-v41-flash",
  "deepseek-v4.1-pro": "deepseek-v4-pro",
  "kimi-k3.1-pro": "kimi-k31",
  "kimi-k3.1": "kimi-k31",
  "glm-5.3": "glm-53",
  "glm-5.3-flash": "glm-53-flash",
  "qwen-3.8-flash": "qwen38-flash",
  "qwen3.8-flash": "qwen38-flash",
});

/** 把请求里的模型名归一成上游真实路由名（不认识的原样返回）。 */
function upstreamModelOf(modelId) {
  const raw = String(modelId || "").trim();
  if (!raw) return raw;
  return MODEL_ALIASES[raw.toLowerCase()] || raw;
}

async function requestJson(url, init = {}) {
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

function pick(node) {
  if (!node || typeof node !== "object") return node;
  if ("result" in node) return node.result;
  if ("data" in node) return node.data;
  return node;
}

function errorText(res, body) {
  return body?.message || body?.msg || body?.error_message || `HTTP ${res.status}`;
}

/** token/get 的响应域基底（模块级记忆：一次探测成功后不再双打）。 */
let activeWebBase = null;

export async function getDumateToken(rawCookie, { force = false } = {}) {
  const cookie = normalizeBaiduCookie(rawCookie);
  const key = cookieKey(cookie);
  const cached = tokenCache.get(key);
  if (!force && cached && cached.expiresAt - TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return cached.token;
  }
  // 双域依次尝试：新域（dumate.baidu.com）为主；301 之前的旧域 cookie 可能仍按
  // www.dumate.cn 种，任一域返回 token 即可（两域同后端）。
  const bases = activeWebBase ? [activeWebBase] : [WEB_BASE, WEB_BASE_FALLBACK];
  let lastError = null;
  for (const base of bases) {
    let res;
    let body;
    try {
      ({ res, body } = await requestJson(`${base}/api/dumate/app/token/get`, {
        headers: webHeaders(cookie, {}, base),
        signal: AbortSignal.timeout(15000),
      }));
    } catch (err) {
      // 网络层失败（超时/连接错）：换下一个域
      lastError = err;
      continue;
    }
    const node = pick(body) || {};
    if (res.ok && node.token) {
      activeWebBase = base;
      const parsed = node.expired_at ? Date.parse(node.expired_at) : NaN;
      tokenCache.set(key, {
        token: String(node.token),
        expiresAt: Number.isFinite(parsed) ? parsed : Date.now() + TOKEN_TTL_MS,
      });
      return String(node.token);
    }
    lastError = new Error(errorText(res, body));
    // 401/403 = cookie 无效：两域同后端同判，换域也不会好
    if (res.status === 401 || res.status === 403) break;
  }
  throw lastError || new Error("DuMate token 获取失败");
}

export async function callDumateChat({ cookie, bodyBuffer, modelId }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  // ★ 社区写法 → 上游真实路由名（见 MODEL_ALIASES）。命中才记一条日志，
  //   否则每次请求都刷一行噪音。
  const upstreamModel = upstreamModelOf(modelId);
  if (upstreamModel !== modelId) {
    logInfo("dumate", `模型别名映射：${modelId} → ${upstreamModel}（上游只认压缩拼写）`);
  }
  body.model = upstreamModel;
  body.stream = true;
  let token = await getDumateToken(cookie);
  let res = await fetchWithHeadersTimeout(`${GATEWAY_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${token}`,
      "X-Dumate-Client-Type": "web",
      "X-Dumate-Account-Id": "global",
    },
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    res.body?.cancel().catch(() => {});
    token = await getDumateToken(cookie, { force: true });
    res = await fetchWithHeadersTimeout(`${GATEWAY_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${token}`,
        "X-Dumate-Client-Type": "web",
        "X-Dumate-Account-Id": "global",
      },
      body: JSON.stringify(body),
    });
  }
  noteRealModel(res, upstreamModel);
  return res;
}

/**
 * 记录上游响应头 `X-Dumate-Gw-Realmodel` 暴露的**真实后端模型**。
 *
 * 上游的路由名是「档位」语义（model-text / dm-auto-model/text.L1 …），真实后端
 * 可能是另一个模型（实测：model-text → deepseek-v4.1-flash-low-latency、glm-5 → glm-5.2、
 * L1 → kimi-k3、L2 → qwen3.8-max）。这条信息对排查「模型行为和名字对不上」极有用，
 * 而值只是模型名、不含任何凭据，所以直接写进网关日志。
 *
 * ★ 不透传给客户端（有意）：我们的 /v1 响应头由 inbound 统一构造
 *   （gateway/inbound-server.js:375 只写 content-type），没有「透传上游头」的约定；
 *   为一个诊断头去改共享的 SSE 写出路径，风险大于收益。真需要时再加。
 */
function noteRealModel(res, requestedModel) {
  try {
    const real = res?.headers?.get?.("x-dumate-gw-realmodel");
    if (real) logInfo("dumate", `真实后端模型：${real}（请求：${requestedModel}）`);
  } catch {
    // 响应头读取失败不影响请求本身
  }
}

export async function dumateCheckin(cookie) {
  try {
    const info = await requestJson(`${WEB_BASE}/api/dumate/points/loginBonusInfo`, {
      headers: webHeaders(cookie),
      signal: AbortSignal.timeout(15000),
    });
    const node = pick(info.body) || {};
    if (node.hasIssued === true || node.has_issued === true) {
      return { status: "already", message: "今日已签到" };
    }
    const claim = await requestJson(`${WEB_BASE}/api/dumate/points/loginBonus`, {
      method: "POST",
      headers: webHeaders(cookie, { "Content-Type": "application/json" }),
      body: "{}",
      signal: AbortSignal.timeout(15000),
    });
    if (claim.res.ok) {
      const points = extractTaskPoints(claim.body);
      return {
        status: "checked-in",
        message: points != null ? `签到成功 +${points} 积分` : "签到成功",
        ...(points != null ? { points } : {}),
      };
    }
    const text = claim.text || "";
    if (/已签到|重复|already/i.test(text)) return { status: "already", message: "今日已签到" };
    return { status: "failed", message: errorText(claim.res, claim.body) };
  } catch (err) {
    return { status: "failed", message: err.message || "DuMate 签到失败" };
  }
}

/**
 * 模型目录探测（DuMate 没有模型列表接口）。
 *
 * ── 2026-10-27 实探结论 ──────────────────────────────────
 * 逐个试过这些路径，全部 404（`api not registered`）：
 *   /apis/v1/models、/apis/v2/models、/apis/v2/model/list、
 *   /apis/{v1,v2}/chat/models、/apis/v2/model、
 *   /api/dumate/{model/list, app/model/list, chat/model/list,
 *     agent/model/list, bot/model, llm/model/list, config}
 * 网关只注册了 `/apis/v1/chat/completions`（传不存在的 model 会返回
 * `invalid_model. api not registered`，不列候选）。
 *
 * ── 2026-11-06 补充：名字从哪来（仍然没有列表接口）
 *   模型清单是**实测**来的，不是查来的：
 *     · 云端网关接受这批内部路由名并 200（注意是压缩拼写）：
 *       kimi-k31 / glm-53 / glm-53-flash / deepseek-v4-pro / deepseek-v41-flash / qwen38-flash
 *     · 加上原有的 model-text / glm-5 / model-artifact-validate
 *     · 自动三档 dm-auto-model/text.L0|L1|L2（模型名即档位）、视觉 model-mm
 *   静态表见 models/catalog/dumate.js；社区点号写法由本文件 MODEL_ALIASES 映射。
 *   ★ 上游一旦真的开放列表接口，把探测逻辑填进下面即可，刷新链路无需改动。
 *
 * 所以这里**如实返回 unsupported**，绝不编造目录。
 */
export async function dumateModels() {
  const err = new Error(
    "DuMate 上游未提供模型列表接口（/apis/*/models 与 /api/dumate/*/model/list 均为 404）；"
    + "继续使用内置的实测模型表（model-text / glm-5 / deepseek-v41-flash / kimi-k31 / glm-53 系列 / 自动三档 dm-auto-model、视觉 model-mm）"
  );
  err.code = "model_refresh_unsupported";
  throw err;
}

export async function dumateBalance(cookie) {
  try {
    const { res, body } = await requestJson(
      `${WEB_BASE}/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai`,
      { headers: webHeaders(cookie), signal: AbortSignal.timeout(15000) }
    );
    if (!res.ok) throw new Error(errorText(res, body));
    const node = pick(body) || {};
    const total = Number(node.totalPoints) || 0;
    const used = Number(node.usedPoints) || 0;
    const left = Math.max(0, total - used);
    return {
      plan: node.isSubscribed ? "DuMate 订阅" : "DuMate",
      credits: left,
      quotas: {
        "积分": { used, total, resetAt: null },
      },
    };
  } catch (err) {
    return { error: err.message || "DuMate 积分查询失败" };
  }
}

// ---------------------------------------------------------------------------
// 活动：抽奖 / 任务（网页凭证接口，与签到同一套 Cookie 鉴权）
// ---------------------------------------------------------------------------

/** 抽奖状态：剩余次数与奖池。 */
export async function dumateDrawStatus(cookie) {
  try {
    const { res, body } = await requestJson(`${WEB_BASE}/api/dumate/activity/growth-plan/draw/status`, {
      headers: webHeaders(cookie),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false, message: errorText(res, body) };
    const node = pick(body) || {};
    return {
      ok: true,
      remaining: Number(node.remaining_draws ?? node.remainingDraws ?? 0) || 0,
      prizes: Array.isArray(node.prizes) ? node.prizes : [],
      mine: Array.isArray(node.my_prizes) ? node.my_prizes : [],
    };
  } catch (err) {
    return { ok: false, message: err.message || "抽奖状态查询失败" };
  }
}

/**
 * 抽一次奖。
 *
 * `request_id` 是幂等键，**每次必须新生成**：服务端据此防重复扣次数，
 * 复用同一个值会让第二次抽奖被当成重复请求。
 *
 * 积分与会员类奖品抽到即到账（status=SUCCESS），不需要另调领奖接口；
 * 只有需要填联系方式的实物奖品才走 claim。
 */
export async function dumateDraw(cookie, requestId = randomUUID()) {
  try {
    const { res, body } = await requestJson(`${WEB_BASE}/api/dumate/activity/growth-plan/draw`, {
      method: "POST",
      headers: webHeaders(cookie, { "Content-Type": "application/json" }),
      body: JSON.stringify({ request_id: requestId }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return { ok: false, message: errorText(res, body) };
    const node = pick(body) || {};
    return { ok: true, remaining: node.remaining_draws ?? node.remainingDraws ?? null, result: node };
  } catch (err) {
    return { ok: false, message: err.message || "抽奖失败" };
  }
}

/**
 * 活动任务列表。
 *
 * 返回结构是 `{ groups: [{ group_code, group_name, tasks: [...] }] }`，**不是平铺数组**。
 * 任务是否完成看 `completed_count >= repeat_count`——这是客户端自身的判定口径。
 */
export async function dumateTasks(cookie) {
  try {
    const { res, body } = await requestJson(`${WEB_BASE}/api/dumate/activity/growth-plan/tasks`, {
      headers: webHeaders(cookie),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false, message: errorText(res, body) };
    const node = pick(body) || {};
    const groups = Array.isArray(node.groups) ? node.groups : [];
    const flat = [];
    for (const group of groups) {
      for (const task of Array.isArray(group?.tasks) ? group.tasks : []) {
        const repeat = Number(task?.repeat_count) || 1;
        const done = Number(task?.completed_count) || 0;
        flat.push({
          taskId: task?.task_id,
          type: task?.task_type,
          title: task?.title || "",
          // QUERY_INPUT 类任务要发的内容（服务端据此校验）
          query: task?.query || "",
          rewardPoints: Number(task?.reward_points) || 0,
          repeat,
          completed: done,
          done: done >= repeat,
          group: group?.group_code || "",
        });
      }
    }
    return { ok: true, tasks: flat, pending: flat.filter((t) => !t.done) };
  } catch (err) {
    return { ok: false, message: err.message || "任务列表查询失败" };
  }
}

/** 完成任务（QUERY_INPUT 类需要带 query 内容）。 */
export async function dumateCompleteTask(cookie, taskId, query = "") {
  try {
    const payload = { task_id: taskId };
    if (query) payload.query = query;
    const { res, body } = await requestJson(`${WEB_BASE}/api/dumate/activity/growth-plan/task/complete`, {
      method: "POST",
      headers: webHeaders(cookie, { "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return { ok: false, message: errorText(res, body) };
    return { ok: true, result: pick(body) || {} };
  } catch (err) {
    return { ok: false, message: err.message || "完成任务失败" };
  }
}
