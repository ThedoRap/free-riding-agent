import { directFetch } from "../net/direct-fetch.js";
import { relayFetch } from "../relays/client.js";
import { getProvider } from "./providers.js";

/**
 * 用量查询 + 解析（
 * POST + 空 JSON body + Authorization Bearer + provider 头集；
 * code 0 后解析 data.Response.Data.Accounts[]：
 * - refill 包（DeductionEndTime - CycleEndTime > 2d）读 Cycle* 字段，按 Monthly/Weekly/Daily 归档；
 * - bonus 包读裸 Capacity* 字段；
 * - "Total Points" 聚合行置首。
 *
 * 通道：白名单内域名可走中继（§7.4）——按调用方给的 fetcher 分流。
 */

function num(precise, plain) {
  const n = Number(precise ?? plain);
  return Number.isFinite(n) ? n : 0;
}

function parseResetTime(resetValue) {
  if (!resetValue) return null;
  try {
    if (typeof resetValue === "number") {
      return new Date(resetValue < 1e12 ? resetValue * 1000 : resetValue).toISOString();
    }
    if (typeof resetValue === "string") {
      if (/^\d+$/.test(resetValue)) {
        const ts = Number(resetValue);
        return new Date(ts < 1e12 ? ts * 1000 : ts).toISOString();
      }
      return new Date(resetValue).toISOString();
    }
    return null;
  } catch {
    return null;
  }
}

function refillCadence(acc) {
  const start = parseResetTime(acc.CycleStartTime);
  const end = parseResetTime(acc.CycleEndTime);
  if (start && end) {
    const days = (new Date(end).getTime() - new Date(start).getTime()) / 86400000;
    if (days <= 1.5) return "Daily";
    if (days <= 10) return "Weekly";
  }
  return "Monthly";
}

/**
 * 查询并解析用量。返回：
 * - { ok: true, plan, quotas, checkedAt }
 * - { ok: false, reason: "credential_invalid" | "upstream_error", message }
 */
export async function queryUsage(providerId, accessToken, {
  relay = null, // 传 relay 记录则走中继（白名单内域名），否则直连
} = {}) {
  const provider = getProvider(providerId);
  if (!provider) return { ok: false, reason: "upstream_error", message: `未知 provider：${providerId}` };
  if (!accessToken) return { ok: false, reason: "credential_invalid", message: "凭据不可用" };

  const fetchFn = relay
    ? (url, init) => relayFetch(relay, url, init)
    : (url, init) => directFetch(url, init);

  let res;
  try {
    res = await fetchFn(provider.usage.url, {
      method: "POST",
      headers: {
        ...provider.headers,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: "{}",
    });
  } catch {
    return { ok: false, reason: "upstream_error", message: "上游不可达" };
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: "credential_invalid", message: "凭据无效或已过期" };
  }
  if (!res.ok) {
    return { ok: false, reason: "upstream_error", message: `用量接口错误（HTTP ${res.status}）` };
  }

  let json;
  try {
    json = await res.json();
  } catch {
    return { ok: false, reason: "upstream_error", message: "上游响应不是 JSON" };
  }
  if (json?.code !== 0) {
    return { ok: false, reason: "upstream_error", message: `用量错误：${json?.msg || "unknown"}` };
  }

  const data = json?.data?.Response?.Data || {};
  const accounts = Array.isArray(data.Accounts) ? data.Accounts : [];
  if (accounts.length === 0) {
    return { ok: true, plan: provider.label, quotas: {}, checkedAt: new Date().toISOString() };
  }

  const cycleEndMs = (acc) => {
    const r = parseResetTime(acc.CycleEndTime);
    return r ? new Date(r).getTime() : Number.POSITIVE_INFINITY;
  };
  // DeductionEndTime 可能是 ISO 字符串或 epoch 数字，两种都要能解析。
  const deductionEndMs = (acc) => {
    const r = parseResetTime(acc.DeductionEndTime);
    return r ? new Date(r).getTime() : Number.NaN;
  };
  const REFILL_GAP_MS = 2 * 24 * 60 * 60 * 1000;
  const isRefill = (acc) => {
    const ce = cycleEndMs(acc);
    const de = deductionEndMs(acc);
    return Number.isFinite(ce) && Number.isFinite(de) && de - ce > REFILL_GAP_MS;
  };
  const byExpiry = (a, b) => cycleEndMs(a) - cycleEndMs(b);

  const refills = accounts.filter(isRefill).sort(byExpiry);
  const bonuses = accounts.filter((a) => !isRefill(a)).sort(byExpiry);

  const quotas = {};
  let totalUsed = 0;
  let totalCount = 0;
  refills.forEach((acc) => {
    totalUsed += num(acc.CycleCapacityUsedPrecise, acc.CycleCapacityUsed);
    totalCount += num(acc.CycleCapacitySizePrecise, acc.CycleCapacitySize);
  });
  bonuses.forEach((acc) => {
    totalUsed += num(acc.CapacityUsedPrecise, acc.CapacityUsed);
    totalCount += num(acc.CapacitySizePrecise, acc.CapacitySize);
  });
  quotas["Total Points"] = {
    used: Math.round(totalUsed * 100) / 100,
    total: Math.round(totalCount * 100) / 100,
    resetAt: null,
  };
  const seenRefill = {};
  refills.forEach((acc) => {
    const base = refillCadence(acc);
    seenRefill[base] = (seenRefill[base] || 0) + 1;
    const name = seenRefill[base] > 1 ? `${base} ${seenRefill[base]}` : base;
    quotas[name] = {
      used: num(acc.CycleCapacityUsedPrecise, acc.CycleCapacityUsed),
      total: num(acc.CycleCapacitySizePrecise, acc.CycleCapacitySize),
      resetAt: parseResetTime(acc.CycleEndTime),
      // 补量包到点自动刷回：到期时间是「下次刷新」，不是「额度要作废」。
      refill: true,
    };
  });
  bonuses.forEach((acc, i) => {
    quotas[`Bonus Pack ${i + 1}`] = {
      used: num(acc.CapacityUsedPrecise, acc.CapacityUsed),
      total: num(acc.CapacitySizePrecise, acc.CapacitySize),
      resetAt: parseResetTime(acc.CycleEndTime),
      // 奖励包**不补**：过期即作废，所以紧急度必须按它自己的到期时间排，
      // 否则带 Bonus 的账号与不带 Bonus 的账号排序会打平（用户反馈「不先用快过期的」）。
      refill: false,
    };
  });

  const basePkg = refills[0] || accounts[0] || {};
  const plan = basePkg.PackageName || basePkg.SubProductName || provider.label;
  return { ok: true, plan, quotas, checkedAt: new Date().toISOString() };
}
