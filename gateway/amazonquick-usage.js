/**
 * Amazon Quick 额度查询（qbs-event profile/usage）。
 *
 * ── 移植来源
 *   请求与信封：参考实现 quick2api internal/quick/client.go:472-547 FetchUsage。
 *   解析：client.go:550-587 ParseQuota。
 *   真实样本：internal/quick/client_test.go:26-46（本文件测试用同一份样本）。
 *
 * ── 信封（client.go:474-491 / :519-546）
 *   请求体：
 *     {"eventType":"invokeAgent",
 *      "eventBody":{"invokeAgent":{"path":"profile/usage",
 *        "queryParams":{"_method":"GET","surfaceType":"QUICK_WORK_DESKTOP_WINDOWS"},
 *        "body":{}}}}
 *   响应逐层解包：
 *     outer.eventResponse.invokeAgentResponse → 若为字符串再 JSON.parse
 *     → 若 {type:"api_response", body:"<json>"} 再把 body 解成对象
 *   任一层缺失都回落到上一层（参考实现同款），不猜形状。
 *
 * ── 401/403 的语义
 *   参考实现把它抛成 AuthError（client.go:512-514），由上层「强制续期 + 重试
 *   一次」。这里同样带 authRejected 标记，让 quota-service 能区分「凭据被拒」
 *   与「接口不通」。
 */

import { randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { DEFAULT_SURFACE_TYPE } from "./amazonquick.js";

/**
 * 调一次 qbs-event profile/usage（client.go:473-518，逐字）。
 *
 * @param {object} p
 * @param {string} p.tenantUrl   账号 meta.tenantUrl
 * @param {string} p.accessToken 明文 access token
 * @param {string} [p.surfaceType]
 * @param {Function} [p.fetchFn] 出网通道（quota-service 传 loginFetchByRelayId 的结果）
 * @returns {Promise<object>} 解包后的 usage 对象（形状见 ParseQuota）
 * @throws {Error & {authRejected?:boolean, status?:number}}
 */
export async function fetchQuickUsage({ tenantUrl, accessToken, surfaceType = DEFAULT_SURFACE_TYPE, fetchFn = directFetch }) {
  const tenant = String(tenantUrl || "").trim().replace(/\/+$/, "");
  if (!tenant) throw new Error("该 Amazon Quick 账号缺少 tenant_url（meta.tenantUrl）");
  if (!accessToken) throw new Error("该 Amazon Quick 账号缺少 access token");

  const envelope = {
    eventType: "invokeAgent",
    eventBody: {
      invokeAgent: {
        path: "profile/usage",
        queryParams: { _method: "GET", surfaceType },
        body: {},
      },
    },
  };
  const res = await fetchFn(`${tenant}/integration/quick-work/qbs-event`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      // client.go:497 的追踪头：每次请求一个新 UUID
      "x-amzn-qs-internal-trace-id": randomUUID(),
    },
    body: JSON.stringify(envelope),
  });
  const text = await res.text().catch(() => "");
  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Amazon Quick 额度接口鉴权失败（HTTP ${res.status}）：${String(text).slice(0, 200)}`);
    err.authRejected = true;
    err.status = res.status;
    throw err;
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`qbs-event profile/usage failed (${res.status}): ${truncate(text, 300)}`);
  }

  let outer = null;
  try {
    outer = JSON.parse(text);
  } catch {
    throw new Error("qbs-event profile/usage 返回的不是合法 JSON");
  }
  // ── 逐层解包（client.go:519-546，逐字）
  let inner = outer;
  if (isPlainObject(outer?.eventResponse) && outer.eventResponse.invokeAgentResponse !== undefined) {
    inner = outer.eventResponse.invokeAgentResponse;
  }
  if (typeof inner === "string") {
    try {
      inner = JSON.parse(inner);
    } catch {
      // 不是 JSON 的字符串：保持原样，最终由下面回落到 outer
    }
  }
  if (isPlainObject(inner)) {
    if (inner.type === "api_response" && typeof inner.body === "string") {
      try {
        const bodyObj = JSON.parse(inner.body);
        if (isPlainObject(bodyObj)) return bodyObj;
      } catch {
        // body 不是 JSON：把 api_response 本身交出去（调用方会判「没额度字段」）
      }
    }
    return inner;
  }
  return isPlainObject(outer) ? outer : {};
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncate(s, max) {
  const str = String(s == null ? "" : s);
  return str.length <= max ? str : `${str.slice(0, max)}...`;
}

/** Go 的 toInt64 语义：数字取整，其它一律 0（client.go:593-607）。 */
function toInt(v) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Math.trunc(Number(v));
  return 0;
}

/** 该字段在上游 JSON 里是否真的给了（用于「缺字段就不出行」，见文件头）。 */
function present(m, key) {
  const v = m[key];
  if (v === undefined || v === null) return false;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") return v.trim() !== "" && Number.isFinite(Number(v));
  return false;
}

/**
 * profile/usage → 结构化额度（client.go:550-587，逐字解析 + 字段存在标记）。
 *
 * 只有出现**至少一个**可识别字段才返回对象（参考实现 `hasAny` 判据）；
 * 否则返回 null —— 调用方据此如实报「上游没返回可识别的额度字段」。
 *
 * ★ 本仓在参考实现的数值之外多带一个 `has` 标记：面板按「字段缺失就不出该行」
 *   渲染（任务要求：不许把缺字段造 0）。参考实现用 Go 零值，无法区分
 *   「上游说 0」与「上游没说」，所以这一层标记是必要的补充，不改变数值语义。
 *
 * @returns {{monthly:object|null, session:object|null, subscription:object|null}|null}
 */
export function parseQuickQuota(raw) {
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) return null;
  let hasAny = false;
  let monthly = null;
  let session = null;
  let subscription = null;

  if (isPlainObject(raw.monthly)) {
    const m = raw.monthly;
    monthly = {
      used: toInt(m.used),
      limit: toInt(m.limit),
      percent: toInt(m.percent),
      resetsAt: toInt(m.resets_at),
      has: {
        used: present(m, "used"),
        limit: present(m, "limit"),
        percent: present(m, "percent"),
        resetsAt: present(m, "resets_at"),
      },
    };
    if (monthly.has.used || monthly.has.limit || monthly.has.percent) hasAny = true;
  }
  if (isPlainObject(raw.session)) {
    const s = raw.session;
    session = {
      used: toInt(s.used),
      limit: toInt(s.limit),
      percent: toInt(s.percent),
      resetsAt: toInt(s.resets_at),
      resumeInMinutes: toInt(s.resume_in_minutes),
      has: {
        used: present(s, "used"),
        limit: present(s, "limit"),
        percent: present(s, "percent"),
        resetsAt: present(s, "resets_at"),
        resumeInMinutes: present(s, "resume_in_minutes"),
      },
    };
    if (session.has.used || session.has.limit || session.has.percent) hasAny = true;
  }
  if (isPlainObject(raw.subscription)) {
    const sub = raw.subscription;
    const subscriptionType = typeof sub.subscription_type === "string" ? sub.subscription_type : "";
    const trialStatus = isPlainObject(sub.free_trial_metadata) && typeof sub.free_trial_metadata.status === "string"
      ? sub.free_trial_metadata.status
      : "";
    if (subscriptionType || trialStatus) {
      subscription = { subscriptionType, trialStatus };
      hasAny = true;
    }
  }
  if (!hasAny) return null;
  return { monthly, session, subscription };
}
