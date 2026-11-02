import { createRequire } from "node:module";
import { directFetch } from "../net/direct-fetch.js";
import { logWarn } from "./logbuf.js";

/**
 * MonkeyCode（长亭科技）网关 —— 国内版（monkeycode-ai.com）/ 国际版
 * （monkeycode-ai.net）共用一套实现，按 provider id 参数化地区。
 *
 * ── 上游协议（参考 monkeycode/ 逆向文档 + task-runner.ts，照抄）────
 * 不是「一次 HTTP 请求一次回答」的 OpenAI 协议，而是**多步会话**：
 *   ① POST /api/v1/users/tasks        建任务（带 image_id / model_id / cli_name）
 *   ② WS   /api/v1/users/tasks/stream?id=<taskId>&mode=new  挂任务流
 *   ③ 连接后**必须先发** auto-approve + user-input，上游才开始跑
 *   ④ 下行 {type, kind?, data?, timestamp?} JSON 帧 → 翻成 OpenAI chunk
 *
 * 下行信封：ping（回一条 {"type":"ping"}）/ task-started /
 * task-running kind=acp_event（data 是 ACP 事件 JSON 串）/
 * task-running kind=acp_ask_user_question（自动回 reply-question）/
 * task-ended（终态，data 可能带最终 usage）/ task-error（终态）。
 *
 * ── 实测结论（摘自参考实现，必须遵守）──────────────────────────
 *   · session cookie 名 `monkeycode_ai_session`，TTL 30 天、HttpOnly + Secure
 *     + SameSite=Lax；上游**没有 refresh 接口**（30 天硬限制，不可续期），
 *     过期只能重新粘贴；
 *   · 建任务必须带 image_id（VM 镜像 UUID），它**不在**登录响应里——参考
 *     实现从已有任务列表（GET /users/tasks?page=1&size=5）的 task.image.id
 *     发现；新用户取不到时必须手动填，缺它建不出任务；
 *   · `auto-approve` 不发，任务会停在第一个工具调用；Agent 提问自动回
 *     `reply-question`（answers_json:"" / cancelled:false），任务继续走；
 *   · user-input 发推荐的新格式：`{"content":"<base64>","attachments":[]}`
 *     的 JSON 串（后端按「存储格式 → 新格式 → 纯文本」三级解析）；
 *   · interface_type 决定容器里的 coding agent：openai_responses → codex、
 *     anthropic → claude、其余（含缺失）→ opencode（最通用的一档兜底）；
 *   · 模型目录 id 是 `{provider}/{model}`（provider 为空退化成 model），
 *     建任务用的 model_id 是目录条目的 UUID（upstreamId）——客户端点名的
 *     名字与发上游的 UUID 是两回事；
 *   · 业务码表：HTTP 40100=登录态失效、40002/40003/40004=账号不可用、
 *     10811=已有运行中的任务（HTTP 409）、50000=上游服务端错误；
 *   · 任务流超时：空闲 300 秒（上游每 10 秒有 ping，空闲即断线）或总时长
 *     1 小时（与 resource.life 对齐）——到点后上游 VM 本来也要回收；
 *   · 上游对陌生 UA 会加风控：出站 UA 用参考实现同款 `monkeycode-local-proxy`。
 *
 * ── 凭据（不写字面量）─────────────────────────────────────────
 * 账号 accessToken 存 session cookie 裸值；meta.imageId 存 VM 镜像 UUID。
 */

// Node 18 没有全局 WebSocket，用项目依赖里的 ws（纯 JS 实现，支持自定头）
const require = createRequire(import.meta.url);
const WebSocket = require("ws");

const REGIONS = {
  cn: {
    id: "cn",
    label: "国内版",
    siteOrigin: "https://monkeycode-ai.com",
  },
  intl: {
    id: "intl",
    label: "国际版",
    siteOrigin: "https://monkeycode-ai.net",
  },
};

export function monkeycodeRegion(providerId) {
  if (providerId === "monkeycode-intl") return REGIONS.intl;
  return REGIONS.cn;
}

/**
 * 出站基址：`MONKEYCODE_BASE_URL` / `MONKEYCODE_INTL_BASE_URL` 可覆盖
 * （参考 region.rs 的 env_override 同款——自建 / 测试环境用；覆盖只影响
 * 本网关打上游的地址，不改站点身份，Origin/Referer 头仍按站点伪装）。
 */
function baseUrlOf(region) {
  const envKey = region === REGIONS.intl ? "MONKEYCODE_INTL_BASE_URL" : "MONKEYCODE_BASE_URL";
  const value = String(process.env[envKey] || "").trim().replace(/\/+$/, "");
  return value || region.siteOrigin;
}

const SESSION_COOKIE_NAME = "monkeycode_ai_session";
// 建任务默认宿主机（公共主机；自建站点可用 MONKEYCODE_HOST_ID /
// MONKEYCODE_INTL_HOST_ID 覆盖）。公共主机上 resource.life 最大 3 小时，
// 本家用 1 小时在限额内。
const DEFAULT_HOST_ID = "public_host";
// 出站 UA（参考实现同值；上游对陌生 UA 会加风控）
const USER_AGENT = "monkeycode-local-proxy";

const CREATE_TIMEOUT_MS = 30_000;
// 任务总时长上限：与建任务的 resource.life（1 小时）对齐（参考 TASK_TIMEOUT_MS
// 同值，注释原文「matches resource.life」——到点后上游 VM 本来也要回收）
const TASK_TIMEOUT_MS = 60 * 60 * 1000;
// 空闲兜底下限（上游每 10 秒有 ping，正常不会触发）
const MIN_IDLE_MS = 30_000;
const DEFAULT_IDLE_MS = 300_000;

function hostId(region) {
  const envKey = region === REGIONS.intl ? "MONKEYCODE_INTL_HOST_ID" : "MONKEYCODE_HOST_ID";
  const value = String(process.env[envKey] || "").trim();
  return value || DEFAULT_HOST_ID;
}

/** 站内 JSON 请求的公共头（Origin / Referer 伪装成站点自身的前端请求）。 */
function jsonHeaders(region) {
  return {
    "User-Agent": USER_AGENT,
    Origin: region.siteOrigin,
    Referer: `${region.siteOrigin}/`,
    Accept: "application/json",
  };
}

/** 公共头 + 鉴权 cookie。 */
function authedHeaders(region, session, cookieName = SESSION_COOKIE_NAME) {
  return { ...jsonHeaders(region), Cookie: `${cookieName}=${session}` };
}

/** 业务码 / 文案（`message` → `msg` 兜底；HTTP 200 + code!=0 也是错误）。 */
function businessCode(payload) {
  const code = Number(payload?.code);
  return Number.isFinite(code) ? code : null;
}

function upstreamMessage(payload) {
  return String(payload?.message || payload?.msg || "").trim();
}

// ── session 归一化（粘贴式登录的输入形态很杂）──────────────────

/**
 * 归一化粘贴的 session：剥 `Cookie:` / `monkeycode_ai_session=` / `;` /
 * 引号与所有空白。不剥的话会把一整行当 cookie 值发给上游（稳定 401）。
 */
export function normalizeMonkeycodeSession(raw) {
  let text = String(raw || "").trim();
  if (/^cookie:/i.test(text)) text = text.replace(/^cookie:/i, "").trim();
  if (text.startsWith(SESSION_COOKIE_NAME)) {
    const rest = text.slice(SESSION_COOKIE_NAME.length);
    if (rest.startsWith("=")) text = rest.slice(1).trim();
  }
  const semi = text.indexOf(";");
  if (semi >= 0) text = text.slice(0, semi).trim();
  text = text.replace(/^["']+|["']+$/g, "").trim();
  return text.replace(/\s+/g, "");
}

// ── HTTP 客户端（status 校验 / 目录 / 任务列表）────────────────

async function getJson(region, path, session, what, cookieName = SESSION_COOKIE_NAME, baseOverride = null) {
  const url = `${baseOverride || baseUrlOf(region)}${path}`;
  const res = await directFetch(url, {
    headers: authedHeaders(region, session, cookieName),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 403) {
    throw new Error(`${what}：MonkeyCode 登录态已失效，请重新粘贴 session（HTTP ${res.status}）`);
  }
  if (!res.ok) {
    const detail = upstreamMessage(json);
    throw new Error(`${what}返回 HTTP ${res.status}${detail ? `：${detail}` : ""}`);
  }
  return json;
}

/**
 * 登录态校验：GET /api/v1/users/status（200 + code:0 即已登录），
 * 返回 {session, userId, name}。过期只能重新粘贴（上游无续期）。
 */
export async function verifyMonkeycodeSession(providerId, rawSession, { cookieName = SESSION_COOKIE_NAME, baseUrl = null } = {}) {
  const region = monkeycodeRegion(providerId);
  const session = normalizeMonkeycodeSession(rawSession);
  if (!session) throw new Error("请粘贴 MonkeyCode 的 session cookie");
  if (session.length > 8192) throw new Error("session 过长，请确认粘贴的是 cookie 值");
  const profilePath = cookieName === "baizhi_session" ? "/api/v1/user/profile" : "/api/v1/users/status";
  const payload = await getJson(region, profilePath, session, "登录状态校验", cookieName, baseUrl);
  if (businessCode(payload) !== 0) {
    const detail = upstreamMessage(payload);
    throw new Error(
      `MonkeyCode 登录态校验失败：${detail || `请确认 session 有效且站点选对（${region.label} ${region.siteOrigin}）`}`
    );
  }
  const data = payload?.data && typeof payload.data === "object" ? payload.data : {};
  // user 可能落在 data.user（docs 形态），也可能是 data 本身（mvp 的兜底）
  const user = data.user && typeof data.user === "object" ? data.user : data;
  const userId = String(user?.id || "").trim();
  let name = "";
  for (const key of ["name", "nickname", "display_name", "email"]) {
    const value = String(user?.[key] || "").trim();
    if (value) {
      name = value;
      break;
    }
  }
  return { session, userId, name };
}

/** best-effort 从已有任务列表发现 image_id（新用户无任务时取不到，返回空串）。 */
export async function discoverMonkeycodeImageId(providerId, session, { cookieName = SESSION_COOKIE_NAME } = {}) {
  const region = monkeycodeRegion(providerId);
  try {
    const payload = await getJson(region, "/api/v1/users/tasks?page=1&size=5", session, "任务列表查询", cookieName);
    const data = payload?.data && typeof payload.data === "object" ? payload.data : payload || {};
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    for (const task of tasks) {
      const id = String(task?.image?.id || "").trim();
      if (id) return id;
    }
  } catch {
    // 失败返回空串：这是增强而不是前置条件，不能因为它失败就判整个登录失败
  }
  return "";
}

// ── 模型目录 ──────────────────────────────────────────────────

const catalogs = new Map(); // regionId → { models, fetchedAt }
const CATALOG_TTL_MS = 10 * 60_000;

/** interface_type → 上游 CLI / Agent 名（task-runner.ts 的映射，未知回落 opencode）。 */
function cliNameFor(interfaceType) {
  const kind = String(interfaceType || "").trim().toLowerCase();
  if (kind === "openai_responses") return "codex";
  if (kind === "anthropic") return "claude";
  return "opencode";
}

/** 上游条目 → 目录条目（id 是 `{provider}/{model}`；保留建任务要用的 upstreamId / cliName）。 */
/**
 * 把上游的展示名压成「模型名」。
 *
 * 上游给的 display_name 形如 `MONKEYCODE-ULTRA/极致模型-5.6-SOL`、
 * `monkeycode-basic/glm-5.3-flash` —— 前半段是**订阅档位**（basic/pro/ultra）
 * 或中文档位词（极致/专业/标准），不是模型标识。面板上满屏这种长串既难读，
 * 也把同一个模型按档位拆成好几条。
 *
 * 规则：去掉档位前缀与档位词，保留模型名；档位信息本来就有独立字段
 * （accessLevel / locked），不需要塞进名字里。
 *   MONKEYCODE-ULTRA/极致模型-5.6-SOL → GPT 5.6 Sol
 *   monkeycode-basic/glm-5.3-flash     → GLM 5.3 Flash
 */
const TIER_PREFIX_RE = /^(?:monkeycode[-_])?(?:basic|pro|ultra)[-_/]/i;
const TIER_WORD_RE = /(极致模型|极致|专业模型|专业|标准模型|标准|基础模型|基础)[-_/]?/g;

/** 品牌名大小写修正表（上游写法太随便，展示时统一）。 */
const BRAND_CASE = new Map([
  ["gpt", "GPT"],
  ["glm", "GLM"],
  ["qwen", "Qwen"],
  ["kimi", "Kimi"],
  ["minimax", "MiniMax"],
  ["deepseek", "DeepSeek"],
  ["claude", "Claude"],
  ["gemini", "Gemini"],
  ["grok", "Grok"],
  ["llama", "Llama"],
  ["sonnet", "Sonnet"],
  ["opus", "Opus"],
  ["haiku", "Haiku"],
  ["flash", "Flash"],
  ["pro", "Pro"],
  ["max", "Max"],
  ["ultra", "Ultra"],
  ["luna", "Luna"],
  ["sol", "Sol"],
  ["terra", "Terra"],
  ["astra", "Astra"],
]);

/** 去档位：`monkeycode-ultra/gpt-5.6-sol` → `gpt-5.6-sol`。 */
function stripTier(text) {
  let out = String(text || "").trim();
  for (let i = 0; i < 3 && TIER_PREFIX_RE.test(out); i += 1) out = out.replace(TIER_PREFIX_RE, "");
  return out.replace(TIER_WORD_RE, "").replace(/^[-_/\s]+/, "").trim();
}

/** 模型名美化：按 - _ / 切词，品牌名走大小写表，其余首字母大写。 */
function prettifyModel(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  return raw
    .split(/[-_/\s]+/)
    .filter(Boolean)
    .map((token) => {
      const lower = token.toLowerCase();
      if (BRAND_CASE.has(lower)) return BRAND_CASE.get(lower);
      // `qwen3.7` / `k2.6` 这类：品牌前缀大写化，数字版本前补空格
      for (const [brand, pretty] of BRAND_CASE) {
        if (lower.startsWith(brand) && /^[0-9]/.test(token.slice(brand.length))) {
          return `${pretty} ${token.slice(brand.length)}`;
        }
      }
      return token.charAt(0).toUpperCase() + token.slice(1);
    })
    .join(" ")
    .trim();
}

/** 真品牌名白名单（判断「display_name 里到底有没有写品牌」）。 */
const REAL_BRANDS = ["gpt", "glm", "qwen", "kimi", "minimax", "deepseek", "claude", "gemini", "grok", "llama", "o1", "o3", "o4"];

/**
 * 展示名：优先用去掉档位后的 display_name，但 display_name 常常**把品牌名
 * 塞进了档位前缀里**（`MONKEYCODE-ULTRA/极致模型-5.6-SOL` 的 GPT 只存在于
 * 模型段 `gpt-5.6-sol` 里，display_name 压根没写）。所以：
 *   · display_name 去掉档位后若命中真品牌白名单，就用它；
 *   · 否则回落到 id 的模型段（`gpt-5.6-sol`）—— 那里品牌一定在。
 *
 * 不能用「≥2 个字母」判断：`SOL` / `TERRA` / `LUNA` 这类代号也会命中，
 * 于是 `5.6-SOL` 被当成有品牌、品牌名反而丢了（实测踩过）。
 */
function modelDisplayName(rawDisplay, modelName) {
  const fromDisplay = stripTier(rawDisplay);
  const fromModel = stripTier(modelName);
  const lower = String(fromDisplay || "").toLowerCase();
  const hasRealBrand = REAL_BRANDS.some((brand) => lower.includes(brand));
  const source = fromDisplay && hasRealBrand ? fromDisplay : fromModel;
  return prettifyModel(source) || prettifyModel(fromModel) || String(modelName || "");
}

function mapModelEntry(row) {
  const modelName = String(row?.model || "").trim();
  if (!modelName || row?.is_hidden === true) return null;
  const provider = String(row?.provider || "").trim();
  const id = provider ? `${provider}/${modelName}` : modelName;
  const contextLimit = Number(row?.context_limit) || 0;
  const outputLimit = Number(row?.output_limit) || 0;
  // 上游用 `is_free` 标免费模型。**必须同时落成 rateMultiplier:0** ——
  // 目录白名单（models/catalog.js 的 applyDynamicProviderModels）不保留 isFree，
  // 刷新一次就丢，面板退化成「倍率未公布」。0 倍率才是面板倍率列能用的形状。
  const isFree = row?.is_free === true;
  const pricing = row?.pricing && typeof row.pricing === "object" ? row.pricing : {};
  const inputPrice = Number(row?.input_price ?? pricing.input_price);
  const outputPrice = Number(row?.output_price ?? pricing.output_price);
  const hasPricing = Number.isFinite(inputPrice) || Number.isFinite(outputPrice);
  return {
    id,
    name: modelDisplayName(row?.display_name, modelName),
    upstreamId: String(row?.id || "").trim(),
    cliName: cliNameFor(row?.interface_type),
    interfaceType: String(row?.interface_type || "").trim(),
    ...(contextLimit > 0 ? { maxInputTokens: contextLimit } : {}),
    ...(outputLimit > 0 ? { maxOutputTokens: outputLimit } : {}),
    ...(row?.is_free != null ? { isFree } : {}),
    ...(isFree ? { rateMultiplier: 0 } : {}),
    ...(row?.access_level ? { accessLevel: String(row.access_level) } : {}),
    ...(row?.remark ? { desc: String(row.remark) } : {}),
    ...(hasPricing ? { blendedPrice: (Number.isFinite(inputPrice) ? inputPrice : 0) + (Number.isFinite(outputPrice) ? outputPrice : 0) } : {}),
  };
}

/** 目录与倍率解析：价格可来自条目自身或嵌套 pricing；参考价为渠道内最低付费混合价。 */
export function parseMonkeycodeModels(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload || {};
  const rows = Array.isArray(data.models) ? data.models : Array.isArray(data) ? data : [];
  const models = rows.map(mapModelEntry).filter(Boolean);
  const reference = Math.min(...models.filter((row) => !row.isFree && Number(row.blendedPrice) > 0).map((row) => row.blendedPrice));
  return models.map((row) => {
    const { blendedPrice, ...entry } = row;
    if (!Number.isFinite(blendedPrice) || blendedPrice <= 0 || !Number.isFinite(reference) || reference <= 0) return entry;
    return { ...entry, rateMultiplier: entry.isFree ? 0 : Math.round((blendedPrice / reference) * 1000) / 1000 };
  });
}

/** available 仅按模型 UUID 补充价格；通用目录的 model/interface_type 等字段不被覆盖。 */
export function mergeMonkeycodeAvailablePricing(models, payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload || {};
  const rows = Array.isArray(data) ? data : Array.isArray(data.models) ? data.models : [];
  const prices = new Map();
  for (const row of rows) {
    const id = String(row?.id || "").trim();
    if (!id) continue;
    const input = Number(row?.input_price);
    const output = Number(row?.output_price);
    if (Number.isFinite(input) || Number.isFinite(output)) {
      prices.set(id, {
        blended: (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0),
        isFree: row?.is_free === true,
        accessLevel: row?.access_level ? String(row.access_level) : null,
      });
    }
  }
  const reference = Math.min(...[...prices.values()].filter((row) => !row.isFree && row.blended > 0).map((row) => row.blended));
  return models.map((model) => {
    const price = prices.get(model.upstreamId);
    if (!price || !Number.isFinite(reference) || reference <= 0) return model;
    return {
      ...model,
      ...(price.accessLevel ? { accessLevel: price.accessLevel } : {}),
      rateMultiplier: price.isFree || model.isFree ? 0 : Math.round((price.blended / reference) * 1000) / 1000,
    };
  });
}

export async function monkeycodeBalance(providerId, token, { cookieName = SESSION_COOKIE_NAME } = {}) {
  const region = monkeycodeRegion(providerId);
  const session = normalizeMonkeycodeSession(token);
  if (!session) throw new Error("MonkeyCode 账号缺少 session，请重新粘贴登录态");
  const [walletPayload, subscriptionPayload] = await Promise.all([
    getJson(region, "/api/v1/users/wallet", session, "钱包额度查询", cookieName),
    getJson(region, "/api/v1/users/subscription", session, "会员档查询", cookieName).catch(() => null),
  ]);
  const wallet = walletPayload?.data || {};
  const dailyLimit = Number(wallet.daily_token_limit) || 0;
  const dailyRemaining = Number(wallet.daily_token_balance);
  const remaining = Number.isFinite(dailyRemaining) ? dailyRemaining : dailyLimit;
  const points = (Number(wallet.balance) || 0) / 1000;
  const planId = String(subscriptionPayload?.data?.plan || "basic").toLowerCase();
  const planLabels = { basic: "基础会员", pro: "专业会员", ultra: "极致会员" };
  return {
    plan: planLabels[planId] || planId,
    credits: points,
    quotas: {
      今日额度: {
        used: Math.max(0, dailyLimit - remaining),
        total: dailyLimit,
        remaining,
        resetAt: null,
      },
      积分: { used: 0, total: points, balance: points, resetAt: null },
    },
    detail: { planId, subscription: subscriptionPayload?.data || null },
  };
}

/**
 * 拉取模型目录（GET /api/v1/users/models）。
 * 响应：{code:0, data:{models:[…]}}（也有 {models:[…]} 的兼容形态）。
 */
export async function monkeycodeModels(providerId, token, { cookieName = SESSION_COOKIE_NAME } = {}) {
  const region = monkeycodeRegion(providerId);
  const session = normalizeMonkeycodeSession(token);
  if (!session) throw new Error("MonkeyCode 账号缺少 session，请重新粘贴登录态");
  const payload = await getJson(region, "/api/v1/users/models", session, "模型目录查询", cookieName);
  const models = parseMonkeycodeModels(payload);
  let available = null;
  try {
    available = await getJson(region, "/api/v1/users/models/available", session, "会员模型价格查询", cookieName);
  } catch {
    // 私有化旧后端没有 available：仅通用目录，倍率保持原样。
  }
  const merged = mergeMonkeycodeAvailablePricing(models, available);
  const subscription = await getJson(region, "/api/v1/users/subscription", session, "会员档查询", cookieName).catch(() => null);
  const planId = String(subscription?.data?.plan || "").toLowerCase();
  const ranks = { basic: 0, pro: 1, ultra: 2 };
  const planRank = Object.hasOwn(ranks, planId) ? ranks[planId] : null;
  const unlocked = planRank == null ? merged : merged.map((model) => {
    const requiredRank = ranks[String(model.accessLevel || "basic").toLowerCase()] ?? 0;
    return requiredRank > planRank ? { ...model, locked: true } : model;
  });
  if (unlocked.length === 0) {
    throw new Error("MonkeyCode 模型目录为空或格式不认识（保留现有清单）");
  }
  catalogs.set(region.id, { models: unlocked, fetchedAt: Date.now() });
  return unlocked;
}

/**
 * 按客户端请求的名字反查建任务参数（精确匹配链：目录 id → 上游真名 →
 * upstreamId；不做模糊 / 默认回落——把「找不到」静默换成另一个模型，
 * 就是「选了 A、用的是 B」）。
 */
function resolveTaskModel(region, requested) {
  const wanted = String(requested || "").trim();
  if (!wanted) return null;
  const slot = catalogs.get(region.id);
  const models = slot?.models || [];
  const lower = wanted.toLowerCase();
  const matched =
    models.find((m) => !m.locked && m.id.toLowerCase() === lower) ||
    models.find((m) => !m.locked && (m.id.includes("/") ? m.id.split("/").slice(1).join("/") : m.id).toLowerCase() === lower) ||
    models.find((m) => !m.locked && String(m.upstreamId || "").toLowerCase() === lower);
  if (!matched || !matched.upstreamId) return null;
  return { modelId: matched.upstreamId, cliName: matched.cliName || "opencode", model: matched.id };
}

// ── prompt 折叠 ───────────────────────────────────────────────

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part?.text === "string" ? part.text : typeof part?.input_text === "string" ? part.input_text : ""
      )
      .join("");
  }
  return "";
}

/** OpenAI messages → {content, systemPrompt}（system 单列，user/assistant 加角色前缀）。 */
export function buildMonkeycodePrompt(messages) {
  if (!Array.isArray(messages)) throw new Error("请求缺少 messages 数组");
  let systemPrompt = null;
  const parts = [];
  for (const message of messages) {
    const role = String(message?.role || "user");
    const text = messageText(message);
    if (role === "system") {
      if (systemPrompt == null && text.trim()) systemPrompt = text;
      continue;
    }
    if (!text.trim()) continue;
    if (role === "user") parts.push(`[User]\n${text}`);
    else if (role === "assistant") parts.push(`[Assistant]\n${text}`);
    else parts.push(text);
  }
  const content = parts.join("\n\n");
  if (!content.trim()) {
    throw new Error("messages 里没有可发送的文本内容：MonkeyCode 只接收文本提示词（图片 / 文件附件不在本期范围）");
  }
  return { content, systemPrompt };
}

// ── 建任务 ────────────────────────────────────────────────────

/** 建任务请求体（逐字对照参考 build_body）。 */
function buildTaskBody(region, target, prompt, imageId) {
  const body = {
    content: prompt.content,
    host_id: hostId(region),
    image_id: imageId,
    model_id: target.modelId,
    cli_name: target.cliName,
    resource: { core: 1, memory: 1073741824, life: 3600 },
    repo: { repo_url: "", branch: "master", repo_filename: "", zip_url: "" },
  };
  const system = String(prompt.systemPrompt || "").trim();
  if (system) body.system_prompt = system;
  return body;
}

/** 建任务失败怎么翻译（参考 task.rs 的码表）。 */
function translateCreateError(status, payload) {
  const detail = upstreamMessage(payload);
  const suffix = detail ? `：${detail}` : "";
  if (status === 401 || status === 403) {
    return new Error(`MonkeyCode 登录态已失效或无权访问（HTTP ${status}）：请在账号页重新粘贴 session${suffix}`);
  }
  if (status === 402) {
    return new Error(`MonkeyCode 账户额度不足（HTTP 402），请确认订阅 / 余额后再试${suffix}`);
  }
  if (status === 404) {
    return new Error(`MonkeyCode 模型或镜像不存在（HTTP 404），请确认模型清单与账号的 image_id 仍然有效${suffix}`);
  }
  if (status === 409) {
    return new Error(`MonkeyCode 建任务冲突（HTTP 409，可能已有运行中的任务）${suffix}`);
  }
  if (status === 429) {
    return new Error(`MonkeyCode 请求过于频繁（HTTP 429），请稍后重试${suffix}`);
  }
  if (status >= 500) {
    return new Error(`MonkeyCode 建任务返回 HTTP ${status}（上游故障，可稍后重试）${suffix}`);
  }
  return new Error(`MonkeyCode 建任务返回 HTTP ${status}${suffix}`);
}

/** HTTP 200 + 业务码 → 错误（码表：40100 / 40002-40004 / 10811 / 50000）。 */
function checkBusinessCode(payload) {
  const code = businessCode(payload);
  if (code == null || code === 0) return null;
  const message = upstreamMessage(payload);
  const suffix = message ? `：${message}` : "";
  if (code === 40100) {
    return new Error(`MonkeyCode 登录态已失效（code 40100）：请在账号页重新粘贴 session${suffix}`);
  }
  if (code === 40002 || code === 40003 || code === 40004) {
    return new Error(`MonkeyCode 账号不可用（code ${code}：密码错误 / 被封禁 / 未激活）${suffix}`);
  }
  if (code === 10811) {
    return new Error(`MonkeyCode 该账号已有正在运行的任务（code 10811），请等它结束或先停止它${suffix}`);
  }
  if (code === 50000) {
    return new Error(`MonkeyCode 上游服务端错误（code 50000，可稍后重试）${suffix}`);
  }
  return new Error(`MonkeyCode 建任务失败（业务码 ${code}）${suffix}`);
}

async function createTask(region, session, imageId, target, prompt, cookieName = SESSION_COOKIE_NAME) {
  const url = `${baseUrlOf(region)}/api/v1/users/tasks`;
  const res = await directFetch(url, {
    method: "POST",
    headers: { ...authedHeaders(region, session, cookieName), "Content-Type": "application/json" },
    body: JSON.stringify(buildTaskBody(region, target, prompt, imageId)),
    signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!(res.status >= 200 && res.status < 300)) throw translateCreateError(res.status, payload);
  const businessError = checkBusinessCode(payload);
  if (businessError) throw businessError;
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload || {};
  for (const key of ["id", "task_id", "ID"]) {
    const value = String(data?.[key] || "").trim();
    if (value) return value;
  }
  throw new Error("MonkeyCode 建任务响应里没有 task id（上游响应形态变化？）");
}

// ── 任务流（WebSocket）────────────────────────────────────────

/** WS 握手头：站点自身前端发起的形态（Origin / Cookie / Accept-Language / Cache-Control / Pragma）。 */
function wsHeaders(region, session, cookieName = SESSION_COOKIE_NAME) {
  return {
    "User-Agent": USER_AGENT,
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    Origin: region.siteOrigin,
    Cookie: `${cookieName}=${session}`,
  };
}

/** 起始 user-input：新上行格式 {"content":"<base64>","attachments":[]} 的 JSON 串。 */
function userInputPayload(prompt) {
  return JSON.stringify({ content: Buffer.from(prompt, "utf8").toString("base64"), attachments: [] });
}

/** SSE 帧字节（`data: <json>\n\n`）。 */
function sseFrame(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

/**
 * 消费任务流并把 ACP 事件翻成 OpenAI chat SSE（字节字符串累积后一次性回）。
 *
 * 终态四个出口，每个都给下游收尾（finish 帧 + [DONE]，或错误帧 + [DONE]）：
 * task-ended / task-error / 连接被关 / 空闲或总时长超时。参考在这几处是
 * 「静默 resolve、靠客户端等 EOF」；本网关必须显式收尾——客户端的 SSE
 * 解析器等的是 [DONE]，只断连接会被渲染成「回答被截断」。
 */
async function driveTaskStream(socket, { chatId, model, includeUsage, push, close }) {
  const state = {
    content: "",
    reasoning: "",
    tools: [],
    lastToolIndex: -1,
    usage: null,
    roleSent: false,
    finished: false,
  };

  const chunkFrame = (delta, finishReason = null) =>
    push(
      sseFrame({
        id: chatId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })
    );

  const ensureRole = () => {
    if (state.roleSent) return;
    state.roleSent = true;
    chunkFrame({ role: "assistant" });
  };

  const mergeUsage = (source) => {
    if (!source || typeof source !== "object") return;
    const next = { ...(state.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }) };
    let changed = false;
    for (const [key, target] of [
      ["input_tokens", "prompt_tokens"],
      ["output_tokens", "completion_tokens"],
      ["total_tokens", "total_tokens"],
    ]) {
      const value = Number(source?.[key]);
      // 参考按**累计值**处理：非零才覆盖
      if (Number.isFinite(value) && value !== 0) {
        next[target] = value;
        changed = true;
      }
    }
    if (changed) state.usage = next;
  };

  const pushToolCall = (name, input) => {
    const index = state.tools.length;
    // ACP 的 tool_call 事件不携带 id：用任务 id 拼 idx 保证稳定且唯一
    //（客户端做 tool_use/tool_result 配对时需要）。
    const task = chatId.startsWith("chatcmpl-") ? chatId.slice("chatcmpl-".length) : chatId;
    const id = `call_${index}_${task}`;
    state.tools.push({ id, name, arguments: input });
    state.lastToolIndex = index;
    chunkFrame({
      tool_calls: [{ index, id, type: "function", function: { name, arguments: input } }],
    });
  };

  const appendToolArguments = (toolName, delta) => {
    if (!delta) return;
    let index;
    if (!toolName) {
      index = state.lastToolIndex;
    } else {
      index = -1;
      for (let i = state.tools.length - 1; i >= 0; i--) {
        if (state.tools[i].name === toolName) {
          index = i;
          break;
        }
      }
    }
    if (index == null || index < 0 || !state.tools[index]) return;
    state.tools[index].arguments += delta;
    state.lastToolIndex = index;
    chunkFrame({ tool_calls: [{ index, function: { arguments: delta } }] });
  };

  const finishFrames = () => {
    if (state.finished) return;
    state.finished = true;
    chunkFrame({}, "stop");
    if (includeUsage) {
      push(
        sseFrame({
          id: chatId,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          usage: state.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        })
      );
    }
    push("data: [DONE]\n\n");
  };

  const failFrames = (message) => {
    if (state.finished) return;
    state.finished = true;
    // 错误路径不发 usage 帧：带 usage 且 choices 为空的帧是 OpenAI 流式的
    // 收尾帧形态，在它之后补错误帧等于让按收尾帧判定的客户端看不到失败
    push(sseFrame({ error: { message, type: "upstream_error" } }));
    push("data: [DONE]\n\n");
  };

  /** ACP 事件（data 是 JSON 串）→ 帧。返回要回给上游的控制消息（或 null）。 */
  const handleAcp = (acp) => {
    switch (acp?.type) {
      case "agent_message_chunk": {
        const text = String(acp?.text ?? acp?.content ?? "");
        if (!text) return null;
        ensureRole();
        state.content += text;
        chunkFrame({ content: text });
        return null;
      }
      case "agent_thought_chunk": {
        const text = String(acp?.text ?? acp?.content ?? "");
        if (!text) return null;
        ensureRole();
        state.reasoning += text;
        // 本仓思考通道约定走 reasoning_content（参考是 [Thinking] 拼正文）
        chunkFrame({ reasoning_content: text });
        return null;
      }
      case "tool_call": {
        const name = String(acp?.tool_name || "").trim() || "unknown";
        const input =
          typeof acp?.tool_input === "string"
            ? acp.tool_input
            : acp?.tool_input != null
              ? JSON.stringify(acp.tool_input)
              : "";
        ensureRole();
        pushToolCall(name, input);
        return null;
      }
      case "tool_call_update": {
        const delta =
          typeof acp?.tool_input === "string"
            ? acp.tool_input
            : typeof acp?.delta === "string"
              ? acp.delta
              : "";
        const name = String(acp?.tool_name || "").trim();
        // 参考只打日志不产帧；文档把 tool_input/delta 描述为**增量**，
        // OpenAI 侧按增量下发客户端才能拼出完整参数
        appendToolArguments(name, delta);
        return null;
      }
      case "usage_update": {
        mergeUsage(acp);
        return null;
      }
      default:
        // plan / available_commands_update / 未知：仅忽略（参考同）
        return null;
    }
  };

  /** 一条下行文本帧 → 处理。返回要回给上游的控制消息（或 null）。 */
  const handleMessage = (raw) => {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null; // 参考同样忽略非 JSON 消息
    }
    switch (parsed?.type) {
      case "ping":
        // 心跳：回一条 ping
        return JSON.stringify({ type: "ping" });
      case "task-started":
        return null;
      case "task-running": {
        if (parsed?.kind === "acp_event") {
          if (typeof parsed?.data !== "string") return null;
          try {
            return handleAcp(JSON.parse(parsed.data));
          } catch {
            return null;
          }
        }
        if (parsed?.kind === "acp_ask_user_question") {
          // Agent 提问 → 自动回 reply-question（answers_json:"" / cancelled:false，
          // 参考同款），任务继续走
          let payload = null;
          if (typeof parsed?.data === "string") {
            const text = parsed.data.trim();
            try {
              payload = JSON.parse(text);
            } catch {
              try {
                payload = JSON.parse(Buffer.from(text, "base64").toString("utf8"));
              } catch {
                payload = null;
              }
            }
          } else if (parsed?.data && typeof parsed.data === "object") {
            payload = parsed.data;
          }
          const requestId = String(payload?.request_id || payload?.id || "");
          if (!requestId) {
            logWarn("gateway", "MonkeyCode Agent 提问无法解析，未自动回复（任务可能停在提问处）");
            return null;
          }
          return JSON.stringify({
            type: "reply-question",
            data: JSON.stringify({ request_id: requestId, answers_json: "", cancelled: false }),
          });
        }
        return null;
      }
      case "task-ended": {
        mergeUsage(parsed?.data);
        finishFrames();
        return null;
      }
      case "task-error": {
        const data = parsed?.data;
        let detail = "任务执行出错（上游未给原因）";
        if (typeof data === "string" && data.trim()) detail = data.trim();
        else if (data && typeof data === "object") {
          for (const key of ["error", "message", "msg"]) {
            const value = String(data?.[key] || "").trim();
            if (value) {
              detail = value;
              break;
            }
          }
        }
        failFrames(`MonkeyCode 任务执行出错：${detail}`);
        return null;
      }
      default:
        return null;
    }
  };

  const idleMs = Math.max(MIN_IDLE_MS, DEFAULT_IDLE_MS);
  const startedAt = Date.now();

  await new Promise((resolve) => {
    let heartbeatTimer = null;
    const armHeartbeat = () => {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = setTimeout(() => {
        fail(`MonkeyCode 任务流空闲超时（${Math.round(idleMs / 1000)} 秒没有任何下行消息）`);
      }, idleMs);
    };
    const totalTimer = setTimeout(() => {
      fail("MonkeyCode 任务超时（超过 1 小时，与建任务的 resource.life 对齐）");
    }, TASK_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(heartbeatTimer);
      clearTimeout(totalTimer);
    };
    const fail = (message) => {
      cleanup();
      try {
        socket.close();
      } catch {
        // 已关闭
      }
      failFrames(message);
      resolve();
    };

    socket.on("message", (raw) => {
      armHeartbeat();
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      let reply = null;
      try {
        reply = handleMessage(text);
      } catch (err) {
        logWarn("gateway", `MonkeyCode 任务流消息处理失败：${err.message || err}`);
      }
      if (reply) {
        try {
          socket.send(reply);
        } catch {
          // 发送失败不终止：下一条消息或终态会再次收尾
        }
      }
      if (state.finished) {
        cleanup();
        try {
          socket.close();
        } catch {
          // 已关闭
        }
        resolve();
      }
    });
    socket.on("close", () => {
      cleanup();
      // 没等到 task-ended 的断连：显式收尾，不学参考的「静默 resolve」
      if (!state.finished) {
        failFrames("MonkeyCode 任务流在收到结束事件之前关闭（任务可能被中断）");
      }
      resolve();
    });
    socket.on("error", (err) => {
      fail(`MonkeyCode 任务流传输错误：${err?.message || err}`);
    });
    armHeartbeat();
  });

  if (!state.finished) {
    // 兜底（理论上 fail/close 已收尾）
    failFrames("MonkeyCode 任务流异常结束");
  }
  // 通知出口「不会再有帧了」：ReadableStream 由此关闭、res.text() 之类
  // 的整体消费方才能拿到 EOF（socket 关闭本身不等于下游流关闭）。
  close();
}

/**
 * 聊天：建任务 → 连任务流 → 发 auto-approve + user-input → 翻成 OpenAI SSE。
 *
 * 返回 fetch Response（`text/event-stream`）。建任务 / 连流阶段的失败
 * 在返回前抛错（还没下发任何字节，编排层照常换账号）。
 */
export async function callMonkeycodeChat({ providerId, token, meta = {}, bodyBuffer, modelId }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const region = monkeycodeRegion(providerId);
  const session = normalizeMonkeycodeSession(token);
  if (!session) {
    throw new Error("MonkeyCode 账号缺少 session，请重新粘贴登录态");
  }
  const imageId = String(meta.imageId || meta.image_id || "").trim();
  if (!imageId) {
    throw new Error(
      `MonkeyCode ${region.label}账号缺少创建任务所需的 image_id（VM 镜像 UUID）：请在账号页编辑该账号填入` +
        "（浏览器登录后，DevTools → Network → POST /api/v1/users/tasks 请求里的 image_id），" +
        "或先在官网跑一个任务让网关自动发现"
    );
  }
  const requested = String(modelId || body?.model || "").trim();
  if (!requested) throw new Error("请求缺少 model");
  // 目录未拉过时先拉一次（建任务要用的 model_id UUID 只能从目录反查）
  if (!catalogs.has(region.id)) {
    catalogs.set(region.id, { models: await monkeycodeModels(providerId, session, meta), fetchedAt: Date.now() });
  }
  const target = resolveTaskModel(region, requested);
  if (!target) {
    throw new Error(`MonkeyCode 模型目录里找不到模型「${requested}」：请在模型管理页刷新清单后重试`);
  }
  const prompt = buildMonkeycodePrompt(body?.messages);
  const taskId = await createTask(region, session, imageId, target, prompt, meta.sessionCookieName || SESSION_COOKIE_NAME);

  // 任务流 WebSocket：`wss://<基址>/api/v1/users/tasks/stream?id=<taskId>&mode=new`
  //（scheme 按参考的 httpToWs 转换：https → wss、http → ws，自建/测试站点走后者）
  const wsBase = baseUrlOf(region).replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  const wsUrl = `${wsBase}/api/v1/users/tasks/stream?id=${encodeURIComponent(taskId)}&mode=new`;
  const socket = new WebSocket(wsUrl, { headers: wsHeaders(region, session, meta.sessionCookieName || SESSION_COOKIE_NAME) });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        socket.terminate();
      } catch {
        // 已关闭
      }
      reject(new Error("MonkeyCode 任务流连接超时（WebSocket 握手未完成）"));
    }, 30_000);
    socket.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      // 握手被拒：401/403 → 登录态失效；其余带状态码
      const status = err?.statusCode || err?.response?.statusCode;
      if (status === 401 || status === 403) {
        reject(new Error(`MonkeyCode 任务流鉴权失败（HTTP ${status}）：请在账号页重新粘贴 session`));
      } else {
        reject(new Error(`MonkeyCode 任务流连接失败：${err?.message || err}`));
      }
    });
  });

  // 连接后必须先发 auto-approve（不发任务会停在第一个工具调用），再发 user-input
  const chatId = `chatcmpl-${taskId}`;
  const encoder = new TextEncoder();
  let closed = false;
  const queue = [];
  let notifyPull = null;

  const push = (text) => {
    queue.push(encoder.encode(text));
    if (notifyPull) {
      const fn = notifyPull;
      notifyPull = null;
      fn();
    }
  };
  const close = () => {
    closed = true;
    if (notifyPull) {
      const fn = notifyPull;
      notifyPull = null;
      fn();
    }
  };

  socket.send(JSON.stringify({ type: "auto-approve" }));
  socket.send(JSON.stringify({ type: "user-input", data: userInputPayload(prompt.content) }));

  // 后台驱动任务流（不 await：SSE 响应必须立刻开始下发）
  driveTaskStream(socket, {
    chatId,
    model: requested,
    includeUsage: body?.stream_options?.include_usage === true,
    push,
    close,
  }).catch((err) => {
    logWarn("gateway", `MonkeyCode 任务流转发结束：${err.message || err}`);
  });

  const stream = new ReadableStream({
    pull(controller) {
      while (queue.length > 0) {
        controller.enqueue(queue.shift());
      }
      if (closed) {
        controller.close();
        return;
      }
      notifyPull = () => {
        while (queue.length > 0) {
          controller.enqueue(queue.shift());
        }
        if (closed) controller.close();
      };
    },
    cancel() {
      try {
        socket.close();
      } catch {
        // 已关闭
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
  });
}
