import { createHash } from "node:crypto";
import { hostname, release } from "node:os";
import { directFetch, fetchWithHeadersTimeout } from "../net/direct-fetch.js";
import { openAIToResponsesBody, responsesSseToOpenAI } from "./responses-bridge.js";

/**
 * KimiCode（Kimi Code 桌面端 / Kimi For Coding 订阅）接入。
 *
 * 协议逆向自 D:\\Kimi Code\\Kimi Code.exe（app.asar，package.json version 1.2.0，
 * build 2026-10-30）。ground truth 在 asar 的 `out/screenshot-*.cjs` 打包块里
 * （bundler 把所有内部模块压成一个 chunk，变量名被压缩，逻辑逐字可读）。
 *
 * ── 端点（全部 `Bearer` + `Accept: application/json`）────────────────────
 *   GET  {base}/me       → 账号与档位：user_id / user_level_name / nickname / region …
 *   GET  {base}/models   → 模型目录：data[].id + limit.context + display_name
 *                          + modalities.input + reasoning.type/effort + protocol
 *   GET  {base}/usages   → 用量：usages.{limit_5h,limit_7d,limit_month_total,
 *                          limit_month_code} 各含 used_ratio / reset_time；
 *                          boosterWallet 是加油包（BOOSTER 钱包，单位「分」）
 *   base = https://api.kimi.com/coding/v1（`KIMI_CODE_BASE_URL` 可覆盖）
 *
 * ── 身份头（asar 逐字核对，2026-10-30）──────────────────────────────────
 * 桌面的 `Md()` / `Pbe()` / `Fbe()` 组装出这一组头，**只在 OAuth 设备码流程里发**
 * （`deviceHeaders: () => Md({...})`）：
 *   User-Agent         = `${productName}/${version}`，productName 取自
 *                        release-channel 模块的 `l`（`kimi-code-desktop`），
 *                        不是 `s`（`s`="Kimi Code"，那是**窗口标题/displayName**）
 *                        → 实际是 "kimi-code-desktop/1.2.0"
 *   X-Msh-Platform     = release-channel 的 `c` = "kimi_code_desktop"
 *                        （`d`="desktop" 是包类型标记，不是这个头）
 *   X-Msh-Version      = app.getVersion()
 *   X-Msh-Device-Name  = os.hostname()
 *   X-Msh-Device-Model = "Windows <release> <arch>" / "macOS …" / 其它
 *   X-Msh-Os-Version   = os.release()
 *   X-Msh-Device-Id    = 首次启动生成的 UUID，落在 ~/.kimi-code/device_id
 *
 * ── 三个查询端点**不带**这些头（同样逐字核对）────────────────────────
 * 桌面 `rxe()`（/usages）、`aSe()`（/me）的请求头只有
 * `{Authorization, Accept: application/json}`；`nf()`（/models）也只有
 * `{...Nd(), ...e.headers, Authorization, Accept}` —— 所有调用方都没传
 * `headers`，所以实际同样是这两个。多发的 X-Msh 头对上游是**客户端指纹差异**，
 * 按「请求头保真优先」的约定一律照抄桌面：查询只发 Bearer + Accept。
 *
 * ── 与旧实现的差异（旧实现按 CPA 快照写，字段名对不上）─────────────────
 *   1. 旧的 /usages 解析读 `usage.limit` / `usage.remaining` / `limits[]`；
 *      桌面端读的是 **snake_case 的 `used_ratio` / `reset_time`**。旧代码把
 *      它写在「主字段缺失才用」的兜底分支里，于是线上一直走不到 → 面板空白。
 *      现在以桌面形状为主，旧形状保留为兜底（上游 A/B 时两边都能出数）。
 *   2. 新增 `boosterWallet`（加油包）解析：过去完全没读，额度页少一块。
 *
 * 注意 `/usage`（单数）与 `/usages` 是**两个端点**；桌面只打复数，单数 404。
 */

const DEFAULT_BASE = "https://api.kimi.com/coding/v1";
const GLOBAL_BASE = "https://api.kimi.ai/coding/v1";
/** 桌面 release-channel 导出 `l`：package 名，作为 UA 的 productName。 */
const PRODUCT_NAME = "kimi-code-desktop";
/** 桌面 release-channel 导出 `c`：`X-Msh-Platform` 的取值。 */
const MSH_PLATFORM = "kimi_code_desktop";
/** 桌面 app.getVersion()（asar 内 package.json version）。 */
export const KIMI_CODE_VERSION = "1.2.0";

/** OAuth（设备码）——桌面 `Vbe` 常量逐字。 */
export const KIMI_CODE_OAUTH = {
  host: "https://auth.kimi.com",
  clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
  deviceAuthorizationPath: "/api/oauth/device_authorization",
  tokenPath: "/api/oauth/token",
};

export function kimiCodeBaseUrl(meta = {}) {
  const explicit = String(meta.baseUrl || process.env.KIMI_CODE_BASE_URL || "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const global = meta.region === "global" || /\.kimi\.ai$/i.test(String(meta.oauthHost || ""));
  return global ? GLOBAL_BASE : DEFAULT_BASE;
}

export function kimiCodeOAuthHost(meta = {}) {
  const explicit = String(
    meta.oauthHost || process.env.KIMI_CODE_OAUTH_HOST || process.env.KIMI_OAUTH_HOST || "",
  ).trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  return meta.region === "global" ? "https://auth.kimi.ai" : KIMI_CODE_OAUTH.host;
}

/** 桌面按模型 betaApi 分流：默认 /messages，显式 Anthropic beta 模型才走 /beta/messages。 */
export function kimiCodeMessagesUrl(meta = {}, { betaApi = false } = {}) {
  return `${kimiCodeBaseUrl(meta)}${betaApi ? "/beta/messages" : "/messages"}`;
}

function baseUrl(meta = {}) {
  return kimiCodeBaseUrl(meta);
}

/** `X-Msh-Device-Model`：桌面 `Rbe()` 逐字（Windows/macOS 两个分支）。 */
function deviceModel() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "darwin") return `macOS ${release()} ${arch}`;
  if (platform === "win32") return `Windows ${release()} ${arch}`;
  return `${platform} ${release()} ${arch}`.trim();
}

/**
 * 设备 ID：桌面 `jd()` 首次启动生成 UUID 并写 `~/.kimi-code/device_id`。
 * 网关没有那个文件，用账号种子派生稳定 32 hex（同账号恒定，重启不变）。
 */
export function kimiCodeDeviceId(seed) {
  return createHash("sha256").update(`kimicode:${String(seed || "")}`).digest("hex").slice(0, 32);
}

/**
 * 桌面身份头集 —— **只用于 OAuth 设备码流程**（见文件头说明）。
 * `meta.deviceId` 若已存在（账号落盘过）优先用它，保证多进程一致。
 */
export function kimiCodeIdentityHeaders(meta = {}) {
  const deviceId = String(meta.deviceId || "").trim() || kimiCodeDeviceId(meta.userId || meta.seed || "");
  return {
    "User-Agent": `${PRODUCT_NAME}/${KIMI_CODE_VERSION}`,
    "X-Msh-Platform": MSH_PLATFORM,
    "X-Msh-Version": KIMI_CODE_VERSION,
    "X-Msh-Device-Name": safeAscii(hostname()),
    "X-Msh-Device-Model": safeAscii(deviceModel()),
    "X-Msh-Os-Version": safeAscii(release()),
    "X-Msh-Device-Id": deviceId,
  };
}

/**
 * 查询端点的请求头 —— 与桌面 `rxe` / `aSe` / `nf` **逐字一致**：
 * 只有 Bearer + Accept，不带 X-Msh 家族。
 */
export function kimiCodeHeaders(token) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** 桌面 `Pd()`：UUID/主机名里出现非 ASCII 时上游会 400，先剥成可打印 ASCII。 */
function safeAscii(value, fallback = "unknown") {
  const clean = String(value || "").replace(/[^\u0020-\u007E]/g, "").trim();
  return clean.length > 0 ? clean : fallback;
}

async function requestJson(url, { token, timeoutMs = 8_000, label } = {}) {
  let res;
  try {
    res = await directFetch(url, {
      headers: kimiCodeHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`${label || "KimiCode"} 请求失败（网络/超时）：${err?.cause?.message || err.message}`);
  }
  const json = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 403) {
    throw new Error("KimiCode 凭证被拒绝（401/403），请重新登录");
  }
  if (!res.ok) throw new Error(`${label || "KimiCode"} 查询失败（HTTP ${res.status}）`);
  return json;
}

/** 账号与套餐档位（桌面 `/me` → `rSe()` 的字段集）。 */
export async function kimiCodingMe(token, meta = {}) {
  const json = await requestJson(`${baseUrl(meta)}/me`, { token, meta, label: "KimiCode /me" });
  const data = json?.data && typeof json.data === "object" ? json.data : json;
  if (!data || typeof data !== "object") throw new Error("KimiCode /me 响应格式异常");
  return data;
}

/**
 * 模型目录。桌面 `hxe()` 的字段映射逐字：
 *   id / display_name / limit.context / modalities.input / reasoning.{type,effort}
 *   / supports_tool_use / tools.dynamic_load / protocol
 * `protocol` 只有 `anthropic` 与 `response`（→ openai_responses）两种；
 * 映射到本仓库的 format：anthropic → "anthropic"，其余 → "openai"。
 */
export async function kimiCodingModels(token, meta = {}) {
  const json = await requestJson(`${baseUrl(meta)}/models`, { token, meta, label: "KimiCode /models" });
  const list = Array.isArray(json?.data) ? json.data : [];
  return list
    .filter((item) => item && typeof item.id === "string" && item.id.length > 0)
    .map((item) => {
      const contextWindow = Number(item?.limit?.context);
      const inputModalities = Array.isArray(item?.modalities?.input) ? item.modalities.input : null;
      const reasoningType = item?.reasoning?.type;
      const effortValid = Array.isArray(item?.reasoning?.effort?.valid)
        ? item.reasoning.effort.valid.filter((v) => typeof v === "string" && v.length > 0)
        : null;
      const protocol = String(item.protocol || "").trim();
      return {
        id: String(item.id),
        name: String(item.display_name || item.id),
        // 桌面 yxe()：Anthropic 模型走 beta.messages；response 对应 OpenAI Responses。
        // 线上部分目录省略 protocol，KimiCode 的默认协议仍是 Anthropic，不能误判成 OpenAI。
        format: protocol === "response" ? "openai_responses" : "anthropic",
        ...(protocol === "anthropic" ? { betaApi: true } : {}),
        ...(Number.isInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
        ...(inputModalities?.includes("image") ? { supportsImages: true } : {}),
        ...(reasoningType === "only" || reasoningType === "both" || reasoningType === "none"
          ? { supportsReasoning: reasoningType !== "none" }
          : {}),
        ...(effortValid?.length ? { supportEfforts: effortValid } : {}),
      };
    });
}

/** KimiCode protocol=response：POST {base}/responses，SSE 转回网关统一 OpenAI 流。 */
export async function callKimiCodeResponsesChat({ token, meta = {}, bodyBuffer, modelId }) {
  let chatBody;
  try {
    chatBody = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  chatBody.model = String(modelId || chatBody.model || "");
  const response = await fetchWithHeadersTimeout(`${kimiCodeBaseUrl(meta)}/responses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(openAIToResponsesBody(chatBody)),
  });
  if (!response.ok) return response;
  return responsesSseToOpenAI(response.body, String(modelId || ""));
}

/** 桌面 `$be()`：把「分」换算成整数美元额度（<1 的零头向上取 1）。 */
function centsToUnits(cents) {
  const units = Number(cents) / 1e6;
  return units > 0 && units < 1 ? 1 : Math.round(units);
}

/**
 * 用量。桌面 `rxe()` + `Zbe()` + `Qbe()` + `txe()` 逐字：
 *
 *   usages.limit_5h / limit_7d / limit_month_total / limit_month_code
 *     每个 = { used_ratio: 0..1, reset_time: ISO 字符串 }
 *   boosterWallet = {
 *     balance: { type: "BOOSTER", amount: <分>, amountLeft: <分> },
 *     monthlyChargeLimit: { priceInCents, currency },
 *     monthlyUsed: { priceInCents, currency },
 *     monthlyChargeLimitEnabled: boolean,
 *   }
 *
 * 返回**原始读数**（usedRatio + resetAt），由 quota-service 决定怎么变成进度条：
 * 上游只给比例，没有绝对积分，所以这里的 5h/7d/月 三个窗口都是百分比轴。
 */
export async function kimiCodingUsages(token, meta = {}) {
  const json = await requestJson(`${baseUrl(meta)}/usages`, { token, meta, label: "KimiCode /usages" });

  // 桌面形状（主）
  const usages = json?.usages && typeof json.usages === "object" ? json.usages : null;
  const windows = {};
  if (usages) {
    // ★ 2026-11-17：标签统一成与其他窗口型渠道一致的写法
    //   （数字与单位间留空格、「周限额」改「周窗口」）。
    //   与 server/services/quota-service.js 的 WINDOW_LABELS 配套；
    //   summarizeQuota 里还有一层 canonicalWindowLabel 兜底旧数据。
    for (const [key, label] of [
      ["limit_5h", "5 小时窗口"],
      ["limit_7d", "周窗口"],
      ["limit_month_total", "月窗口"],
      ["limit_month_code", "月 Code 额度"],
    ]) {
      const win = usages[key];
      if (!win || typeof win !== "object") continue;
      const ratio = toRatio(win.used_ratio);
      if (ratio === null) continue;
      windows[label] = {
        usedRatio: ratio,
        resetAt: typeof win.reset_time === "string" && win.reset_time.length > 0 ? win.reset_time : null,
      };
    }
  }

  // 加油包（BOOSTER 钱包）
  let booster = null;
  const wallet = json?.boosterWallet ?? json?.booster_wallet;
  if (wallet && typeof wallet === "object" && wallet.balance?.type === "BOOSTER") {
    const total = toInt(wallet.balance.amount);
    const left = toInt(wallet.balance.amountLeft);
    if (total !== null && total > 0) {
      const limit = toPrice(wallet.monthlyChargeLimit);
      const used = toPrice(wallet.monthlyUsed);
      booster = {
        total: centsToUnits(total),
        remaining: centsToUnits(left === null ? 0 : left),
        limitEnabled: wallet.monthlyChargeLimitEnabled === true,
        limitAmount: limit?.cents ?? 0,
        usedAmount: used?.cents ?? 0,
        currency: limit?.currency || used?.currency || "USD",
      };
    }
  }

  // 旧形状（CPA 快照：usage.limit/remaining + limits[]）—— 上游 A/B 时兜底
  if (Object.keys(windows).length === 0) {
    const legacy = json?.usage;
    if (legacy && typeof legacy === "object") {
      const limit = Number(legacy.limit);
      const remaining = Number(legacy.remaining);
      if (Number.isFinite(limit) && limit > 0) {
        const used = Number.isFinite(remaining) ? Math.max(0, limit - remaining) : 0;
        windows["周窗口"] = {
          usedRatio: Math.min(1, Math.max(0, used / limit)),
          resetAt: legacy.resetTime || legacy.reset_time || null,
        };
      }
    }
    for (const item of Array.isArray(json?.limits) ? json.limits : []) {
      const minutes = Number(item?.window?.duration) || 0;
      const detail = item?.detail || {};
      const limit = Number(detail.limit);
      const remaining = Number(detail.remaining);
      if (!(limit > 0)) continue;
      const used = Number.isFinite(remaining) ? Math.max(0, limit - remaining) : 0;
      windows[minutes > 0 ? `${minutes} 分钟窗口` : "窗口限额"] = {
        usedRatio: Math.min(1, Math.max(0, used / limit)),
        resetAt: detail.resetTime || detail.reset_time || null,
      };
    }
  }

  return { windows, booster, raw: json };
}

function toRatio(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toInt(value) {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

function toPrice(value) {
  if (!value || typeof value !== "object") return null;
  const cents = toInt(value.priceInCents);
  if (cents === null) return null;
  return { cents, currency: typeof value.currency === "string" ? value.currency : "" };
}

/**
 * 一次性拿全「档位 + 用量」，供 quota-service 单次调用（与桌面面板同源）。
 * @returns {{profile:object, plan:string, windows:object, booster:object|null}}
 */
export async function kimiCodeQuota(token, meta = {}) {
  const profile = await kimiCodingMe(token, meta).catch((err) => {
    // /me 失败时不要连坐用量：档位只是标签，额度才是主数据
    if (/401|403/.test(err.message)) throw err;
    return null;
  });
  const { windows, booster } = await kimiCodingUsages(token, meta);
  const level = String(profile?.user_level_name || "").trim();
  return {
    profile,
    plan: level ? `KimiCode ${level}` : "KimiCode",
    windows,
    booster,
  };
}
