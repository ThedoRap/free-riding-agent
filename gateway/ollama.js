import { directFetch } from "../net/direct-fetch.js";

const BASE = "https://ollama.com";

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function parseOllamaModels(json) {
  const rows = Array.isArray(json?.models) ? json.models : Array.isArray(json?.data) ? json.data : [];
  const seen = new Set();
  const models = [];
  for (const row of rows) {
    const id = String(row?.name || row?.id || row?.model || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: id, format: "openai" });
  }
  if (models.length === 0) throw new Error("Ollama 模型目录为空");
  return models;
}

export async function ollamaModels(token, { fetchFn = directFetch } = {}) {
  const response = await fetchFn(`${BASE}/api/tags`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new Error(json?.error || `Ollama 模型列表 HTTP ${response.status}`);
  return parseOllamaModels(json);
}

export function parseOllamaBalance(json) {
  const included = json?.included || {};
  const quotas = {};
  let legacy = false;

  const allowance = numberOrNull(included.allowance_usd);
  const balance = numberOrNull(included.balance_usd);
  if (allowance !== null && balance !== null) {
    quotas["套餐额度"] = {
      used: Math.max(0, allowance - balance),
      total: allowance,
      remaining: balance,
      resetAt: included.period?.until || null,
      unit: "USD",
      ...(allowance > 0 ? {} : { balance }),
    };
  }

  // 五小时与 Weekly 都展示；零值加购不生成额度行，选号规则见 accounts/selection.js。
  for (const [key, label] of [["session", "Session"], ["weekly", "Weekly"]]) {
    const window = included[key];
    const remaining = numberOrNull(window?.remaining_percent);
    if (remaining === null) continue;
    legacy = true;
    const clamped = Math.min(100, Math.max(0, remaining));
    quotas[label] = {
      used: 100 - clamped,
      total: 100,
      remaining: clamped,
      percent: true,
      resetAt: window?.resets_at || null,
    };
  }

  const purchased = numberOrNull(json?.purchased?.balance_usd);
  if (purchased !== null && purchased > 0) {
    quotas["附加额度"] = {
      used: 0,
      total: purchased,
      balance: purchased,
      remaining: purchased,
      resetAt: null,
      unit: "USD",
    };
  }

  return {
    plan: "Ollama Cloud",
    credits: null,
    quotas,
    ...(Object.keys(quotas).length === 0 ? { note: "上游未返回可识别的额度字段" } : {}),
    ...(legacy ? { note: allowance !== null ? "上游同时返回美元额度与旧版百分比窗口" : "旧版套餐按 Session / Weekly 剩余百分比展示" } : {}),
    ...(allowance !== null ? { quotaUnit: "USD" } : {}),
  };
}

/** GET /api/balance：新套餐给美元额度，旧套餐给 session/weekly 百分比。 */
export async function ollamaBalance(token, { fetchFn = directFetch } = {}) {
  const response = await fetchFn(`${BASE}/api/balance`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new Error(json?.error || `Ollama 余额 HTTP ${response.status}`);
  return parseOllamaBalance(json);
}
