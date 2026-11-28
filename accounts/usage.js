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
      signal: AbortSignal.timeout(15_000),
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

/**
 * CodeBuddy 积分汇总查询（2026-11-04）。
 *
 * ── 为什么需要单独一个函数 ─────────────────────────────────────
 * `queryUsage()` 打的 `get-user-resource` 返回的是**逐笔额度包**：
 * 每笔签到 / 每个任务奖励各占一条，实测单账号 15 条以上，各带独立到期时间。
 * 面板把这堆分项折成 "Total Points" 一行，数字变化很小 ——
 * 用户每天签到 +100，看到的总数几乎不动，就会以为「签到不给积分」。
 *
 * `get-user-resource-summary`（注意路径**没有 /v2**）返回的是客户端顶部
 * 那个口径：聚合后的 Packages + 按来源分组的 CreditGroups + 顶层 TotalCredits。
 *
 * 实测响应（2026-11-04，CN）：
 *   {
 *     code: 0,
 *     data: {
 *       Packages: [{ PackageCode, CycleTotalCapacity: "6054",
 *                    CycleRemainCapacity: "3313.19", CycleUsedCapacity: "2740.81",
 *                    CapacityUnit: "credits", TotalCount: 59 }],
 *       TotalCredits: "3813.19000211",
 *       SubscriptionPackageName: "体验版",
 *       IsPaidUser: false,
 *       CreditGroups: [{ Kind: "plan_base"|"plan_bonus"|"addon"|"benefit",
 *                        Name, CycleTotalCapacity, CycleRemainCapacity, ... }]
 *     }
 *   }
 *
 * 关键点：`CreditGroups` 才是「哪来的积分」，`Kind=benefit` 就是签到/任务
 * 这类平台奖励。有了它，用户能直接看到「今天签到那 100 分在 benefit 组里」。
 *
 * ── 失败策略 ─────────────────────────────────────────────────
 * 这个端点是**附加信息**：取不到时返回 ok:false，调用方应回退到
 * `queryUsage()` 的旧口径，不要让整次配额查询失败。
 */

/** Capacity 字段是字符串数字（"3313.19000211"），统一转成 number。 */
function cap(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** CreditGroups 的 Kind → 中文名。未知 kind 原样显示，不吞掉。 */
const CREDIT_KIND_LABELS = {
  plan_base: "套餐基础积分",
  plan_bonus: "套餐赠送积分",
  addon: "购买积分",
  benefit: "平台奖励积分",
};

/**
 * 查询积分汇总。
 *
 * ── INTL 端点未实测（2026-11-04）───────────────────────────────
 * CN 已用真实账号确认：汇总在 **不带 /v2** 的 `/billing/meter/get-user-resource-summary`。
 * 但 INTL 的 usage 端点是带 /v2 的（`/v2/billing/meter/get-user-resource`），
 * 两侧路径形状不一定同构，且手上没有 INTL 账号可验证。
 *
 * 因此 INTL 走**候选路径依次尝试**：主路径失败（404/非 JSON）时自动试带 /v2 的变体。
 * 两条都失败就返回 ok:false，由调用方回退旧的用量口径 —— 失效模式是
 * 「看不到新的分组视图」，不会让整次配额查询失败。
 *
 * @returns {{ok:true, credits:number, plan:string, groups:Array, packages:Array, isPaid:boolean}
 *          | {ok:false, reason:string, message:string}}
 */
export async function queryCreditSummary(providerId, accessToken, { relay = null, fetchFn = null } = {}) {
  const provider = getProvider(providerId);
  if (!provider) return { ok: false, reason: "upstream_error", message: `未知 provider：${providerId}` };
  if (!accessToken) return { ok: false, reason: "credential_invalid", message: "凭据不可用" };
  const primary = provider.creditSummary?.url;
  if (!primary) return { ok: false, reason: "unsupported", message: "该渠道没有积分汇总端点" };

  // 候选路径：主路径 + （若主路径不带 /v2 且 host 有 /v2 版 usage）带 /v2 的变体
  const candidates = [primary];
  if (!/\/v2\//.test(primary) && /\/v2\/billing\//.test(provider.usage?.url || "")) {
    const alt = primary.replace("/billing/meter/", "/v2/billing/meter/");
    if (alt !== primary) candidates.push(alt);
  }

  // 出网通道：显式 fetchFn 优先（调用方已按账号 relayId 解析过），
  // 其次 relay 记录，最后直连。
  //
  // 注意：`queryUsage()` 只支持 relay 参数、不支持 fetchFn，且配额服务调用它时
  // 不传 relay（沿用旧行为走直连）。所以这两个查询目前**可能走不同通道**：
  // 积分汇总按账号中继出网、用量查询直连。两者都是只读查询，不一致不会造成
  // 数据错乱，但如果某天要统一，得先给 queryUsage 也加上 fetchFn 入参。
  const doFetch = fetchFn
    || (relay ? (url, init) => relayFetch(relay, url, init) : (url, init) => directFetch(url, init));

  let lastError = { reason: "upstream_error", message: "积分接口不可用" };
  for (const endpoint of candidates) {
    const outcome = await fetchCreditSummary(provider, accessToken, endpoint, doFetch);
    if (outcome.ok) return outcome;
    lastError = outcome;
    // 凭据失效不必再试第二个路径
    if (outcome.reason === "credential_invalid") return outcome;
  }
  return lastError;
}

/** 打一次汇总端点并解析；失败返回 { ok:false } 而不是抛异常。 */
async function fetchCreditSummary(provider, accessToken, endpoint, doFetch) {
  let res;
  try {
    res = await doFetch(endpoint, {
      method: "POST",
      headers: {
        ...provider.headers,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, reason: "upstream_error", message: "上游不可达" };
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: "credential_invalid", message: "凭据无效或已过期" };
  }
  if (!res.ok) {
    return { ok: false, reason: "upstream_error", message: `积分接口错误（HTTP ${res.status}）` };
  }

  let json;
  try {
    json = await res.json();
  } catch {
    return { ok: false, reason: "upstream_error", message: "上游响应不是 JSON" };
  }
  if (json?.code !== 0) {
    return { ok: false, reason: "upstream_error", message: `积分错误：${json?.msg || "unknown"}` };
  }

  const data = json?.data || {};
  const packages = Array.isArray(data.Packages) ? data.Packages : [];
  const rawGroups = Array.isArray(data.CreditGroups) ? data.CreditGroups : [];

  // 顶层 TotalCredits 是权威合计；缺失时用 Packages 求和兜底
  const creditedTotal = cap(data.TotalCredits);
  const sumRemain = packages.reduce((sum, p) => sum + cap(p.CycleRemainCapacity), 0);
  const credits = creditedTotal > 0 ? creditedTotal : sumRemain;

  const groups = rawGroups
    .map((g) => {
      const kind = String(g.Kind || "");
      return {
        kind,
        label: CREDIT_KIND_LABELS[kind] || String(g.Name || kind || "其他"),
        remain: cap(g.CycleRemainCapacity),
        total: cap(g.CycleTotalCapacity),
        used: cap(g.CycleUsedCapacity),
        count: Number(g.TotalCount) || 0,
      };
    })
    // 全零组（该账号没有这类积分）不展示，否则界面上全是 0
    .filter((g) => g.total > 0 || g.remain > 0);

  return {
    ok: true,
    credits,
    plan: String(data.SubscriptionPackageName || provider.label),
    isPaid: data.IsPaidUser === true,
    groups,
    packages: packages.map((p, i) => ({
      name: i === 0 ? "主套餐" : `加量包 ${i}`,
      total: cap(p.CycleTotalCapacity),
      remain: cap(p.CycleRemainCapacity),
      used: cap(p.CycleUsedCapacity),
      count: Number(p.TotalCount) || 0,
      unit: String(p.CapacityUnit || "credits"),
    })),
    checkedAt: new Date().toISOString(),
  };
}
