/**
 * 新前端 core：数据访问层（task-15 阶段 A）
 *
 * ── 为什么不直接改 web/js/api.js
 * 旧 index.html 仍指向旧 main.js，13 页里 10 页还在跑旧实现。
 * 改旧 api.js 会影响那些页。所以新 core 独立，逐页切换时新页面 import 这里。
 *
 * ── 行为必须与旧 api.js 完全一致
 * 后端信封 { ok, data }，apiGet 只返回 data；非 2xx 抛错（带 status / payload）。
 * 这些行为旧页面依赖（错误提示走 toast.error(errorMessage(err))），
 * 不一致会导致「切换后错误提示消失」这类静默退化。
 */

const JSON_HEADERS = { "Content-Type": "application/json" };

/** 网关 Key：仅当用户在设置里配了 Key 且面板把它存进 sessionStorage 时才带 */
const KEY_STORAGE = "fwg-gateway-key";

function authHeaders(extra = {}) {
  const h = { ...JSON_HEADERS, ...extra };
  try {
    const k = sessionStorage.getItem(KEY_STORAGE);
    if (k) h["x-api-key"] = k;
  } catch { /* sessionStorage 不可用时静默跳过（隐私模式） */ }
  return h;
}

async function parseEnvelope(res) {
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch {
      throw new Error(`响应不是 JSON（HTTP ${res.status}）`);
    }
  }
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.payload = json;
    throw err;
  }
  return json;
}

export async function apiGet(path) {
  const res = await fetch(path, { headers: authHeaders(), cache: "no-store" });
  return (await parseEnvelope(res))?.data;
}

export async function apiSend(method, path, payload) {
  const res = await fetch(path, {
    method,
    headers: authHeaders(),
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (res.status === 204) return null;
  return (await parseEnvelope(res))?.data;
}

export const apiPost = (path, payload) => apiSend("POST", path, payload);
export const apiPut = (path, payload) => apiSend("PUT", path, payload);
export const apiDelete = (path, payload) => apiSend("DELETE", path, payload);

/** 错误消息归一：页面统一 toast.error(errorMessage(err)) */
export function errorMessage(err) {
  if (!err) return "未知错误";
  if (typeof err === "string") return err;
  return err.message || String(err);
}
