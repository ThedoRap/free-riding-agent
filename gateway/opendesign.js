import { directFetch } from "../net/direct-fetch.js";

/**
 * OpenDesign 套餐用量查询（2026-11-05）。
 *
 * 公开文档只说明「在 Cloud 控制台查看额度」，没有给公开 API。实测：
 *   · 模型网关 https://amr-link.open-design.ai/v1 只认 API Key（Bearer）。
 *   · 控制台接口 https://amr-api.open-design.ai/api/v1/... 只认**登录会话**
 *     （API Key 访问一律 401）。
 *   · 用户指认的用量接口：
 *     GET /api/v1/workspaces/{workspaceId}/billing/coding-plan-usage
 *
 * 因此账号可同时填：
 *   meta.workspaceId —— 工作区 id（不填则先 GET /api/v1/workspaces 取第一个）
 *   meta.session     —— 控制台会话（Cookie 字符串，或已带 Bearer 的 Authorization 值）
 * 没填会话时返回明确原因，面板显示「需要控制台会话」而不是空白或报错弹窗。
 */

const CONSOLE_API = "https://amr-api.open-design.ai/api/v1";

/**
 * 控制台请求的浏览器特征头。
 *
 * 控制台在 Cloudflare 后面（响应头有 Server: cloudflare / cf-ray），
 * 纯 Node 请求很容易被 bot 规则拦。带上与网页一致的 UA/Origin/Referer 能显著提高通过率；
 * 不带也不影响 Bearer 控制键路径（那条本来就少被拦）。
 */
const CONSOLE_BROWSER_HEADERS = {
  Origin: "https://open-design.ai",
  Referer: "https://open-design.ai/cloud/dashboard",
  // 实测：只带 Cookie + 上面两个头会被 401（Cloudflare/better-auth 判定非浏览器）；
  // 补齐与 Chrome 一致的 sec-ch-ua / sec-fetch-* / accept-language 后返回 200。
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
  "accept-language": "zh-CN,zh;q=0.9",
  "sec-ch-ua": '"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-site",
  "cache-control": "no-cache",
  pragma: "no-cache",
};

/**
 * 把用户填的会话统一成请求头。
 *
 * 控制台网页（F12 里能看到 get-session / production?placementKey=vela.web.console…）
 * 用的是 **Cookie 会话**；桌面端 / CLI 设备授权签发的是 `vela_ctrl_…` 控制键（Bearer）。
 * 两种都要支持：
 *   显式前缀 `cookie:` / `bearer:` 优先；
 *   含 `;` 或空格（`k=v; k2=v2`）按 Cookie；
 *   其余按 Bearer。
 * 不能按「含 = 就 Cookie」判断——base64/JWT 里常见 `=` padding，会被误发成 Cookie 头。
 */
export function sessionHeaders(session, { userAgent = "" } = {}) {
  const value = String(session || "").trim();
  if (!value) return null;
  // UA 可被账号 meta.odUserAgent 覆盖：写死的 Chrome 大版本几个月后会"变旧"，
  // Cloudflare 的 UA 新鲜度启发式可能开始拦，届时改这一项即可，无需改代码。
  const browser = userAgent ? { ...CONSOLE_BROWSER_HEADERS, "User-Agent": String(userAgent) } : CONSOLE_BROWSER_HEADERS;
  const prefixed = value.match(/^(cookie|bearer)\s*:\s*(.+)$/is);
  if (prefixed) {
    return prefixed[1].toLowerCase() === "cookie"
      ? { ...browser, Cookie: prefixed[2].trim() }
      : { ...browser, Authorization: `Bearer ${prefixed[2].trim().replace(/^bearer\s+/i, "")}` };
  }
  if (/^bearer\s+/i.test(value)) return { ...browser, Authorization: value };
  if (value.includes(";") || /\s/.test(value)) return { ...browser, Cookie: value };
  return { ...browser, Authorization: `Bearer ${value}` };
}

/** 从任意形状的响应里尽量取出「窗口 / 额度 / 到期」三个维度。 */
export function parseCodingPlanUsage(raw) {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "响应不是 JSON 对象" };
  const pick = (...keys) => {
    for (const key of keys) {
      const value = key.split(".").reduce((acc, part) => (acc && typeof acc === "object" ? acc[part] : undefined), raw);
      if (value !== undefined && value !== null && value !== "") return value;
    }
    return null;
  };
  const number = (value) => {
    // null/undefined/"" 必须是 null 而不是 0：Number(null) === 0 会让「字段不存在」
    // 变成「额度为 0」，既污染 known 判定也会把额度显示成 0。
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const parsed = {
    // 实测 coding-plan-usage 返回 { tier: "go", eligible: true, windows: [...] }
    plan: pick("tier", "plan", "planName", "subscription.plan", "billing.plan") || null,
    status: pick("status", "subscriptionStatus", "subscription.status") || null,
    eligible: typeof raw.eligible === "boolean" ? raw.eligible : null,
    // 套餐到期 / 计费周期结束（面板按这个显示「到期时间」，不要塞进窗口重置）
    expiresAt: pick("expiresAt", "periodEnd", "currentPeriodEnd", "subscription.currentPeriodEnd") || null,
    // 计费周期重置（额度复位）——与「订阅到期」是两个语义，分开存；
    // 刻意不收 currentPeriodEnd：它已进 expiresAt，同一字段两处用会让面板把
    // 「套餐到期」显示成「额度即将重置」。
    periodResetAt: pick("renewsAt", "nextResetAt", "resetAt") || null,
    periodStart: pick("periodStart", "currentPeriodStart", "subscription.currentPeriodStart") || null,
    windows: Array.isArray(raw.windows)
      ? raw.windows.map((w) => ({
          // 实测：/billing/coding-plan-usage 的窗口是
          //   { policyId, durationSeconds, resetMode, usedCredits, limitCredits,
          //     remainingCredits, windowStart, resetsAt }
          durationSeconds: number(w?.durationSeconds),
          used: number(w?.usedCredits ?? w?.used ?? w?.consumed),
          total: number(w?.limitCredits ?? w?.total ?? w?.limit),
          remaining: number(w?.remainingCredits ?? w?.remaining),
          resetAt: w?.resetsAt || w?.resetAt || w?.resets_at || null,
          usedPercent: number(w?.used_percent ?? w?.usedPercent),
          label: w?.label || w?.name || null,
        }))
      : Array.isArray(raw.usageWindows)
        ? raw.usageWindows
        : null,
    walletBalanceUsd: number(pick("wallet_balance_usd", "walletBalanceUsd", "balanceUsd", "wallet.balanceUsd")),
    fiveHour: pick("fiveHour", "window5h", "usage.5h", "usage.fiveHour") || null,
    sevenDay: pick("sevenDay", "window7d", "usage.7d", "usage.sevenDay") || null,
    limitUsd: number(pick("limitUsd", "monthlyLimitUsd", "totalLimitUsd", "usage.limitUsd")),
    usedUsd: number(pick("usedUsd", "usageUsd", "spentUsd", "usage.usedUsd")),
    remainingUsd: number(pick("remainingUsd", "usage.remainingUsd")),
  };
  // 一个字段都没认出来时明确报错：面板显示原因，比显示一堆空白更有用。
  // 不回传原始响应体：控制台返回可能含账号信息，也没必要整包塞进额度缓存。
  const known = parsed.plan || parsed.expiresAt || parsed.periodResetAt || parsed.periodStart || parsed.windows
    || parsed.fiveHour || parsed.sevenDay || parsed.limitUsd !== null || parsed.usedUsd !== null
    || parsed.remainingUsd !== null || parsed.walletBalanceUsd !== null;
  if (!known) return { ok: false, reason: "未识别的用量响应形状（可能是接口已变更）" };
  return { ok: true, ...parsed };
}

/**
 * 拉取上游模型目录（GET /v1/models）。注意显式把 Accept 覆盖成 JSON：
 * 渠道常量里的 Accept 是 SSE（聊天用），拉目录不能带 text/event-stream。
 */
export async function opendesignModels(token, { fetchFn = directFetch } = {}) {
  const res = await fetchFn("https://amr-link.open-design.ai/v1/models", {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(6_000),
  });
  if (!res.ok) throw new Error(`模型列表 HTTP ${res.status}`);
  const json = await res.json().catch(() => null);
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  // 必须返回 {id,name} 对象数组：applyDynamicProviderModels 读 model.id / model.name，
  // 返回裸 string[] 会把目录写成 id:"undefined" 并持久化。
  return list
    .map((item) => {
      const id = typeof item === "string" ? item : item?.id;
      if (typeof id !== "string" || !id) return null;
      const name = typeof item === "object" && typeof item?.name === "string" && item.name ? item.name : id;
      return { id, name };
    })
    .filter(Boolean);
}

/**
 * 查套餐用量。返回 { ok, ... } 或 { error }（quota-service 会把 error 显示在卡片上）。
 */
export async function opendesignUsage({ session, workspaceId = "", userAgent = "", fetchFn = directFetch } = {}) {
  const headers = sessionHeaders(session, { userAgent });
  if (!headers) {
    // 官方 issue #8674：/v1/usage、/v1/me 对 API Key 恒 404；账号侧 amr-api 只认
    // 控制台网页的 Cookie 会话，或桌面端/CLI 设备授权签发的 vela_ctrl_ 控制键。
    return { error: "未填控制台会话：额度与套餐到期需要控制台 Cookie（F12 → Request Headers → Cookie）或 vela_ctrl_ 控制键；API Key 官方暂不支持查询（issue #8674）" };
  }
  let ws = String(workspaceId || "").trim();
  try {
    if (!ws) {
      // /workspaces/current 比列表接口更稳（#8870 实测控制键可读）
      const cur = await fetchFn(`${CONSOLE_API}/workspaces/current`, {
        method: "GET",
        headers: { Accept: "application/json", ...headers },
        signal: AbortSignal.timeout(5_000),
      });
      if (cur.ok) {
        const body = await cur.json().catch(() => null);
        const item = body?.workspace || body?.data || body;
        ws = String(item?.id || item?.workspaceId || "").trim();
      }
    }
    if (!ws) {
      const listRes = await fetchFn(`${CONSOLE_API}/workspaces`, {
        method: "GET",
        headers: { Accept: "application/json", ...headers },
        signal: AbortSignal.timeout(5_000),
      });
      if (listRes.status === 401 || listRes.status === 403) {
        return { error: "控制台会话已失效：请重新登录 OpenDesign 后更新 Cookie（或 vela_ctrl_ 控制键）" };
      }
      if (!listRes.ok) return { error: `工作区列表 HTTP ${listRes.status}` };
      const list = await listRes.json().catch(() => null);
      const items = Array.isArray(list?.workspaces) ? list.workspaces : Array.isArray(list?.data) ? list.data : [];
      ws = String(items[0]?.id || items[0]?.workspaceId || "").trim();
      if (!ws) return { error: "取不到 workspaceId，请在账号里手动填 workspaceId" };
    }
    const res = await fetchFn(`${CONSOLE_API}/workspaces/${encodeURIComponent(ws)}/billing/coding-plan-usage`, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(6_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { error: "控制台会话已失效：请重新登录 OpenDesign 后更新 Cookie（或 vela_ctrl_ 控制键）" };
    }
    if (!res.ok) return { error: `用量接口 HTTP ${res.status}` };
    const json = await res.json().catch(() => null);
    const parsed = parseCodingPlanUsage(json);
    if (!parsed.ok) return { error: parsed.reason };
    // 钱包余额与「钱包到期」另在 /wallet/balance（实测 {balanceUsd, expiresAt}）。
    // 失败不影响主结果：额度窗口已经拿到，余额只是附加信息。
    let wallet = null;
    try {
      const wres = await fetchFn(`${CONSOLE_API}/workspaces/${encodeURIComponent(ws)}/wallet/balance`, {
        method: "GET",
        headers: { Accept: "application/json", ...headers },
        signal: AbortSignal.timeout(5_000),
      });
      if (wres.ok) wallet = await wres.json().catch(() => null);
    } catch {
      // 忽略：余额是可选信息
    }
    const walletBalance = Number(wallet?.balanceUsd);
    return {
      ...parsed,
      workspaceId: ws,
      ...(Number.isFinite(walletBalance) ? { walletBalanceUsd: walletBalance } : {}),
      // 钱包到期与套餐到期分开存：quota 只把 expiresAt 放进 note
      ...(wallet?.expiresAt ? { walletExpiresAt: wallet.expiresAt } : {}),
    };
  } catch (err) {
    return { error: err?.message || "用量查询失败" };
  }
}



