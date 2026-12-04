import { directFetch } from "../net/direct-fetch.js";

const MIMO_PLAN_MODELS_URL = "https://token-plan-cn.xiaomimimo.com/v1/models";
const MIMO_PLAN_QUOTA_URL = "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan";

/**
 * 拉取 MiMo Token Plan 模型列表（GET /v1/models）。
 */
export async function mimoPlanModels(token, { fetchFn = directFetch } = {}) {
  const res = await fetchFn(MIMO_PLAN_MODELS_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const err = new Error(`MiMo Plan 模型列表 HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json().catch(() => null);
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  return list
    .map((item) => {
      const id = typeof item === "string" ? item : item?.id;
      if (typeof id !== "string" || !id) return null;
      const name = typeof item === "object" && typeof item?.name === "string" && item.name ? item.name : id;
      return { id, name };
    })
    .filter(Boolean);
}

/** 解析时间字段为 ISO 字符串（支持 "YYYY-MM-DD HH:mm:ss" 东八区、ISO 字符串及秒/毫秒时间戳）。 */
function parseMimoResetAt(raw) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return new Date(raw < 1e12 ? raw * 1000 : raw).toISOString();
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (!Number.isFinite(n) || n <= 0) return null;
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) {
    const ms = Date.parse(`${text.replace(" ", "T")}+08:00`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * 解析 GET /v1/platform/token_plan 响应为统一额度结构。
 */
export function parseMimoPlanQuota(json) {
  const data = json?.data && typeof json.data === "object" ? json.data : json;
  if (!data || typeof data !== "object") {
    throw new Error("MiMo Plan 返回无效 JSON");
  }
  const quota = data.quota || {};
  const total = Number(quota.total_credits ?? quota.total ?? 0);
  const remaining = quota.remaining_credits != null ? Number(quota.remaining_credits) : null;
  const used = quota.used_credits != null
    ? Number(quota.used_credits)
    : (Number.isFinite(total) && Number.isFinite(remaining) ? Math.max(0, total - remaining) : 0);
  const safeTotal = Number.isFinite(total) && total >= 0 ? total : 0;
  const safeUsed = Number.isFinite(used) && used >= 0 ? used : 0;
  const credits = Number.isFinite(remaining) && remaining >= 0 ? remaining : Math.max(0, safeTotal - safeUsed);
  const planCode = String(data.plan_code || data.planCode || "").trim();
  const plan = planCode ? `MiMo Plan · ${planCode.toUpperCase()}` : "MiMo Plan";
  const resetAt = parseMimoResetAt(data.period?.end_at ?? data.end_at);
  const notes = [];
  if (data.auto_renew === true) notes.push("自动续费已开启");
  return {
    plan,
    credits,
    quotaUnit: "词元",
    quotas: {
      套餐额度: {
        used: safeUsed,
        total: safeTotal,
        resetAt,
        unit: "词元",
        ...(notes.length ? { note: notes.join(" · ") } : {}),
      },
    },
  };
}

/**
 * 查询 MiMo Token Plan 套餐额度（支持账号中继）。
 */
export async function mimoPlanQuota(account, token, { fetchFn = null } = {}) {
  const doFetch = fetchFn
    || (account?.relayId ? await (await import("../net/login-scope.js")).loginFetchByRelayId(account.relayId) : null)
    || directFetch;
  const res = await doFetch(MIMO_PLAN_QUOTA_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`MiMo Plan HTTP ${res.status}`);
  }
  const json = await res.json().catch(() => null);
  return parseMimoPlanQuota(json);
}
