import { directFetch, fetchWithHeadersTimeout } from "../net/direct-fetch.js";
import { healKukuCookie } from "./kuku-engine.js";
import { nativeAgentTurn, kukuNeedsAgentPath, exchangeStokenPure } from "./kuku-agent.js";

// ── STOKEN 换发的双路径 ──────────────────────────────────────
// 优先纯 Node 换发（kuku-agent.js 的 engineSignKey MD5 签名，免本机 DLL）；
// 失败（引擎密钥被上游轮换 / 风控指纹拦截）回落本机官方客户端引擎
// （kuku-engine.js，需要 genflowengine.dll）。两条路径产出同一种业务 STOKEN。
async function healKukuCookiePure(cookieHeader) {
  const bduss = String(cookieHeader || "").match(/(?:^|;\s*)BDUSS=([^;]+)/i)?.[1]?.trim() || "";
  const ptoken = String(cookieHeader || "").match(/(?:^|;\s*)PTOKEN=([^;]+)/i)?.[1]?.trim() || "";
  if (!bduss || !ptoken) return { exchanged: false, cookie: cookieHeader, reason: "missing bduus/ptoken" };
  try {
    const stoken = await exchangeStokenPure(bduss, ptoken);
    // 用换发后的 STOKEN 替换 Cookie 里的 STOKEN（其余原样保留）
    const replaced = String(cookieHeader)
      .split(";")
      .map((segment) => {
        const eq = segment.indexOf("=");
        if (eq <= 0) return segment;
        const name = segment.slice(0, eq).trim();
        if (name.toLowerCase() !== "stoken") return segment;
        return `STOKEN=${stoken}`;
      })
      .join("; ");
    return { exchanged: true, cookie: replaced };
  } catch (err) {
    return { exchanged: false, cookie: cookieHeader, reason: err?.message || "exchange failed" };
  }
}

// 测试缝：单测用（tests/unit/kuku-checkin.test.js）。生产恒为 kuku-engine.js
// 的 healKukuCookie；真实换发要本机官方客户端引擎（genflowengine.dll），
// 单测不得依赖 DLL，故允许临时替换并还原（与 clearForTest 同一取舍）。
let healKukuCookieImpl = healKukuCookie;
// 纯 Node 换发路径同样留测试缝：ensureTokenTriple 先走它（真实实现要打上游
// 通行证接口），单测不得联网。
let healKukuCookiePureImpl = healKukuCookiePure;

/** 仅测试用：临时替换换发实现（传空还原），返回还原函数。生产代码不得调用。 */
export function setHealKukuCookieForTest(impl) {
  healKukuCookieImpl = typeof impl === "function" ? impl : healKukuCookie;
  return () => {
    healKukuCookieImpl = healKukuCookie;
  };
}

/** 仅测试用：临时替换「纯 Node 换发」实现（传空还原），返回还原函数。 */
export function setHealKukuCookiePureForTest(impl) {
  healKukuCookiePureImpl = typeof impl === "function" ? impl : healKukuCookiePure;
  return () => {
    healKukuCookiePureImpl = healKukuCookiePure;
  };
}

// 测试缝：模型目录解析是纯函数，直接暴露给单测（tests/unit/kuku-dumate-models.test.js）。
// 生产路径只经 kukuModels() 调用，不额外暴露给其它模块。
export function parseKukuModelListForTest(json) {
  return parseModelList(json);
}
export function parseCostRatioForTest(value) {
  return parseCostRatio(value);
}

/**
 * KukuAI（百度文库「库库 AI / GenFlowPro」，kuku.baidu.com）上游适配器。
 *
 * ── 协议（上游实测 kuku/ 逆向 app.asar + kuku2api 2026-09-13 实测，照抄）──
 * 上游不是 OpenAI 协议，而是「建会话 → 分配算力 → SSE 流式」三步走：
 *   1. GET  /api/genflowpro/common/userreport → {bdstoken, uinfo, uk}
 *      （会话三件套，600 秒过期，进程级缓存）；
 *   2. POST /wenchain/genflowpro/sendmsg → {session_id, reply_id}；
 *   3. POST /wenchain/genflow/idallochstr（注意是 /wenchain/genflow/ 不是
 *      genflowpro，路径多一段少一段都 404）+ sessionswitch（容错）；
 *   4. POST /wenchain/genflowpro/sse/getchatcontent（SSE）→ 流式文本。
 * SSE 事件只有四类：TEXT_BLOCK_DELTA（增量）/ REPLY_END / DIALOGUE_END（结束）
 * / ERROR。上游没有多轮接续接口：每次请求新建会话，多轮历史拍平为单条 prompt。
 *
 * ── 实测结论（摘自上游实测，必须遵守）──────────────────────────
 *   · app_id=123971023 是客户端硬编码值（另一个 123971202 是云盘流媒体专用，
 *     别混用——缺了这个值 freepoint / sendmsg 会 400 `params error`）；
 *   · 对话链路 query 用网页形态 `clienttype=400&web=1&version=1.4.4`；
 *     余额接口（/bizapi/gfpro/getgfvipremain）不认 app_id，query 只带
 *     channel/clienttype/version；
 *   · Cookie 必须带 `gfprotpl=genflowpro`（恒附加，不在账号里存）；
 *   · 业务接口（userreport / model/list / sendmsg…）认**按产品签发**的
 *     STOKEN：网页登录 Cookie 里那份通行证级 STOKEN 过不了校验
 *     （errno=-6），而余额这类通用接口只看 BDUSS——症状是
 *     「余额正常、模型拉不下」。本网关没有官方客户端引擎（genflowengine.dll）
 *     可换发业务 STOKEN，只能依赖用户粘贴带 genflowpro 作用域 STOKEN 的
 *     完整 Cookie，并在 errno=-6 时给出可读报错；
 *   · userreport 校验完整浏览器会话：只带 BDUSS/STOKEN/gfprotpl 会被判
 *     「未登录」（errno=-6），补上 BAIDUID / BAIDUID_BFESS 后立即可用
 *     （2026-10-07 浏览器对照实测）——因此账号应存整段 Cookie 头；
 *   · 上游对 UA 敏感，不能用 fetch 默认值（kuku2api 实测可用值照抄）；
 *   · 未知模型名上游会静默降级，因此显式回退 `auto`（与上游实测 同一取舍）；
 *   · 模型目录路径是 `/wenchain/genflowpro/model/list`（2026-10-07 逆向
 *     app.asar + 真实凭证实测；旧路径 `model_list` 已废弃返回 404）；
 *   · freepoint 任务面板 `homenew` 的 `claimable_point` 恒 0，不能当领取
 *     门槛（「完成一次对话」UNFINISHED 照样领到 +50）；taskComplete 幂等：
 *     重复领返回 SUCCESS + reward_point=0，「已领过」不算失败。
 *
 * ── 凭据（不写字面量）─────────────────────────────────────────
 * 账号 accessToken 存整段 Cookie 头（BDUSS=…; STOKEN=…; BAIDUID=…; …）。
 * 无 refresh：BDUSS 是百度通行证登录态，过期只能重新登录 / 重新导入。
 */

const BASE_URL = "https://kuku.baidu.com";

// 客户端硬编码 app_id（上游实测 mod.rs：缺了它 freepoint / sendmsg 400 params error）
const APP_ID = 123971023;
const CHANNEL = "chunlei";
// 对话链路 query（kuku2api 实测的网页形态；桌面形态 401/1.6.7 只用于 freepoint）
const WEB_QUERY = "clienttype=400&app_id=123971023&web=1&channel=chunlei&version=1.4.4";
// 客户端会话通道名（kuku2api 实测值）
const CHANNEL_NAME = "kuku_web_genflowpro_v1";
// 默认模型（上游自动选路；未知模型名显式回退它，避免上游静默降级）
const DEFAULT_MODEL = "auto";
// 思考模式默认档（上游实测 固定 3）
const DEFAULT_THINK_MODE = 3;
// 上游对 UA 敏感（kuku2api 实测可用；不能用 fetch 默认值）
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

// 静态兜底模型清单（2026-10-27 线上 model/list 实拉对齐；
// 上一版按 kuku2api 2026-09-13 的 MODEL_IDS 手抄，其中
// deepseek-v4.1-flash 的 provider 后缀已从 tencent 变为 volcengine）
const FALLBACK_MODEL_IDS = [
  "auto",
  "gateway-deepseek-v4.1-flash-volcengine",
  "gateway-deepseek-v4-pro-tencent",
  "gateway-deepseek-v4-flash-tencent",
  "gateway-glm-5.3-flash",
  "glm-5.3",
  "gateway-glm-5.2",
  "gateway-glm-5.1-kuaishou",
  "ernie-5.1",
  "ms-kimi-k3",
  "gateway-kimi-k2.7-code-tencent",
  "gateway-kimi-k2.6",
  "ali-minimax/minimax-m3",
];

// 会话三件套缓存 TTL（上游实测 600 秒，同值）
const TRIPLE_TTL_MS = 600_000;
// 建会话请求超时
const SESSION_TIMEOUT_MS = 60_000;

// ── Cookie / 凭证解析 ─────────────────────────────────────────

/** BDUSS 最小长度（只拦明显残缺的值） */
const MIN_BDUSS_LENGTH = 8;

/**
 * 从整段 Cookie 头解析出请求用 Cookie（核心 + extras + 恒附加 gfprotpl）。
 *
 * 为什么保留全部 Cookie：userreport 校验完整浏览器会话，缺 BAIDUID /
 * BAIDUID_BFESS 会被判「未登录」（2026-10-07 实测）。统计类（Hm_* /
 * HMACCOUNT）对认证无用，剥掉以免 Cookie 头无限膨胀。
 */
function normalizeCookie(rawCookie) {
  const text = String(rawCookie || "").trim();
  if (!text) return "";
  const seen = new Set();
  const parts = [];
  for (const segment of text.split(";")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    const name = segment.slice(0, eq).trim();
    const value = segment.slice(eq + 1).trim();
    if (!name || !value) continue;
    const lower = name.toLowerCase();
    if (lower === "gfprotpl" || lower.startsWith("hm_") || lower === "hmaccount") continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    parts.push(`${name}=${value}`);
  }
  // gfprotpl 恒附加（不是账号里存的东西）
  parts.push("gfprotpl=genflowpro");
  return parts.join("; ");
}

function bdussOf(cookieHeader) {
  const match = String(cookieHeader || "").match(/(?:^|;\s*)BDUSS=([^;]+)/i);
  return match ? match[1].trim() : "";
}

/** 校验账号凭据：必须有像样的 BDUSS，否则给出可读报错。 */
function requireCookie(token) {
  const cookie = normalizeCookie(token);
  if (bdussOf(cookie).length < MIN_BDUSS_LENGTH) {
    throw new Error("KukuAI 账号缺少有效的 BDUSS：请重新登录或重新粘贴完整 Cookie（BDUSS=…; STOKEN=…; …）");
  }
  return cookie;
}

/** 出站通用请求头（Cookie + UA + 同源 Referer/Origin，参考 credentials::request_headers）。 */
function requestHeaders(cookieHeader) {
  return {
    Cookie: cookieHeader,
    "User-Agent": USER_AGENT,
    Referer: `${BASE_URL}/genflowpro`,
    Origin: BASE_URL,
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
}

async function requestJson(url, { headers, method = "GET", body = null, timeoutMs = 30_000 } = {}) {
  const res = await directFetch(url, {
    method,
    headers,
    ...(body != null ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { res, json, text };
}

/** HTTP 401/403 统一译成登录态失效（参考 http.rs 的 translate_status 口径）。 */
function translateHttpError(status, what) {
  if (status === 401 || status === 403) {
    return new Error(`KukuAI 登录态已失效，请重新登录或重新导入该账号（HTTP ${status}）`);
  }
  return new Error(`KukuAI 返回 HTTP ${status}（${what}）`);
}

// ── 会话三件套（userreport，进程级缓存）────────────────────────

const tripleSlots = new Map(); // cookie → { triple, refreshedAt }
// 换发自愈的映射：原始 Cookie → 换发过业务 STOKEN 的 Cookie。
// 登录收尾与转发链路都从这里取「当前应使用的 Cookie」，登录后落库的
// accessToken 用换发后的版本，持久化自愈结果。
const healedByOriginal = new Map();

/** 取某账号当前应使用的 Cookie（有换发记录用换发后的，否则原样返回）。 */
export function effectiveKukuCookie(cookieHeader) {
  return healedByOriginal.get(cookieHeader) || cookieHeader;
}

/**
 * 自愈结果落库的默认实现：锁内读—改—写，只换凭据不重置到期时间。
 *
 * ── 为什么必须落库（审计 F11 / 批 R2 的 N4）────────────────────
 * 自愈（通行证 STOKEN → genflowpro 业务 STOKEN）原先只写进模块级 Map
 * `healedByOriginal`：进程重启后 `effectiveKukuCookie` 回落到盘上的旧 Cookie，
 * 若业务 STOKEN 已轮换而旧值失效，每次请求都要重新换发一次（多余的上游调用 +
 * 风控面）。唯一落库点此前只在扫码登录收尾，等于「治好了但不记病历」。
 *
 * 走 `commitRefreshedCredential` 的锁内读改写（与 MuseWeb 的 Cookie 轮换同一
 * 做法）：聊天路径手里的是请求开始时的账号快照，按 id 回写才不会把并发写入
 * （维护任务、额度刷新）覆盖掉。`keepExpiry`：换发只换 STOKEN，账号的 30 天
 * 估算到期不该被重置。
 */
async function defaultPersistHealedKukuCookie(accountId, cookie) {
  const { commitRefreshedCredential } = await import("../accounts/store.js");
  return commitRefreshedCredential(accountId, { accessToken: cookie }, { keepExpiry: true });
}

/**
 * 把一次自愈结果写回账号（best-effort）。
 *
 * 落盘失败只记日志、不影响本次请求：本次用的一定是内存里的新 Cookie，落盘
 * 只是让**下一次进程启动**也能用上它。把失败抛出去会让一次成功的换发变成
 * 用户可见的报错，得不偿失。
 *
 * @returns {Promise<boolean>} 是否真的写入（无 accountId / 落盘失败 → false）
 */
export async function persistHealedKukuCookie(accountId, cookie, { persistFn = defaultPersistHealedKukuCookie } = {}) {
  const id = String(accountId || "").trim();
  const value = String(cookie || "").trim();
  if (!id || !value) return false;
  try {
    return Boolean(await persistFn(id, value));
  } catch (err) {
    try {
      const { logWarn } = await import("./logbuf.js");
      logWarn("oauth", `KukuAI 自愈 Cookie 落盘失败（本次请求仍用新 Cookie）：${err?.message || err}`);
    } catch {
      // 日志模块本身不可用时不阻断请求
    }
    return false;
  }
}

/**
 * 取（必要时刷新）会话三件套 {bdstoken, uinfo, uk}。
 *
 * uk 可能是字符串也可能是数字（上游实测 ：as_str 拿不到数字，回落转成字符串；
 * uk 空时 model/list 仍能通，但对话接口可能要求非空，两形态都收）。
 *
 * ── 会话自愈（对齐上游，2026-10-08 实测）──
 * 业务接口认 genflowpro 作用域的 STOKEN：网页/扫码登录的通行证级 STOKEN 会
 * 收到 errno=-6。Cookie 里只要有 PTOKEN，就先经官方客户端引擎
 * （kuku-engine.js）向通行证换发一次再重试；换发失败保持原错误路径。
 */
export async function ensureTokenTriple(cookieHeader, {
  force = false,
  accountId = "",
  persistFn = defaultPersistHealedKukuCookie,
} = {}) {
  const now = Date.now();
  if (!force) {
    const slot = tripleSlots.get(cookieHeader);
    if (slot && now - slot.refreshedAt < TRIPLE_TTL_MS) return slot.triple;
  }
  let effective = effectiveKukuCookie(cookieHeader);
  const fetchUserreport = async (cookie) => {
    const url = `${BASE_URL}/api/genflowpro/common/userreport?${WEB_QUERY}`;
    return requestJson(url, { headers: requestHeaders(cookie), timeoutMs: 30_000 });
  };
  let { res, json } = await fetchUserreport(effective);
  if (!res.ok) throw translateHttpError(res.status, "userreport");
  let errno = Number(json?.errno);
  if (errno === -6) {
    // 通行证级 STOKEN 过不了业务校验：尝试换发（纯 Node 签名优先，DLL 兜底）
    let healed = await healKukuCookiePureImpl(effective);
    if (!healed.exchanged) {
      healed = await healKukuCookieImpl(effective);
    }
    if (healed.exchanged) {
      const retry = await fetchUserreport(healed.cookie);
      if (retry.res.ok) {
        healedByOriginal.set(cookieHeader, healed.cookie);
        // 内存 Map 只是同一进程内的缓存：把新 Cookie 写回账号，重启后不用重换
        // （落盘失败只记日志，本次请求照常使用新 Cookie，见 persistHealedKukuCookie）。
        if (accountId) persistHealedKukuCookie(accountId, healed.cookie, { persistFn }).catch(() => {});
        res = retry.res;
        json = retry.json;
        errno = Number(json?.errno);
        effective = healed.cookie;
      }
    }
  }
  // errno=-6 = 业务会话未通过校验（换发也没救回来）。给出可读报错与补救指引。
  if (errno !== 0) {
    const message = json?.show_msg || json?.errmsg || "未知错误";
    if (errno === -6) {
      const hasPtoken = /(?:^|;\s*)PTOKEN=/i.test(cookieHeader);
      throw Object.assign(
        new Error(
          "KukuAI 会话校验未通过（userreport errno=-6）：Cookie 里的 STOKEN 不是 genflowpro " +
            "作用域的业务令牌。" +
            (hasPtoken
              ? "已尝试用本机客户端引擎换发但未成功：请确认已安装「库库AI」官方客户端（或用环境变量 " +
                "WORKBUDDY_GENFLOW_ENGINE_DLL 指定 genflowengine.dll 路径）后重试。"
              : "本次登录没有拿到 PTOKEN（换发的必要材料）。请改用「网页内登录」方式（能收全 Cookie），" +
                "或在官方客户端登录一次后粘贴完整 Cookie。")
        ),
        { code: "validation_failed" }
      );
    }
    throw new Error(`KukuAI 会话校验未通过（userreport errno=${errno}：${message}）——若账号无误，等 1-2 分钟再试`);
  }
  const data = json?.data || {};
  const textOf = (key) => String(data?.[key] ?? "").trim();
  const triple = {
    bdstoken: textOf("bdstoken"),
    uinfo: textOf("uinfo"),
    uk: data?.uk == null ? "" : String(data.uk).trim(),
  };
  if (!triple.bdstoken) {
    throw new Error("KukuAI userreport 返回缺少 bdstoken（上游响应异常）");
  }
  tripleSlots.set(effective, { triple, refreshedAt: now });
  tripleSlots.set(cookieHeader, { triple, refreshedAt: now });
  return triple;
}

/** 会话 query 段（拼在接口 query 后：`&bdstoken=…&uinfo=…&uk=…`）。 */
function tokenQuery(triple) {
  return `&bdstoken=${triple.bdstoken}&uinfo=${triple.uinfo}&uk=${triple.uk}`;
}

// ── 模型归一（未知模型名显式回退 auto，防上游静默降级）──────────

export function resolveKukuModel(name, knownIds = FALLBACK_MODEL_IDS) {
  let id = String(name || "").trim();
  if (id.startsWith("kuku/")) id = id.slice(5).trim();
  if (!id) return DEFAULT_MODEL;
  return knownIds.includes(id) ? id : DEFAULT_MODEL;
}

// ── prompt 折叠（上游无多轮接续接口，拍平为单条 prompt）─────────

function contentText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return null;
}

/** 把 OpenAI messages 压成单条 prompt（参考 chat.rs 的 build_prompt，同口径）。 */
export function buildKukuPrompt(messages) {
  if (!Array.isArray(messages)) return "你好";
  if (messages.length === 0) return "你好";
  if (messages.length === 1) return contentText(messages[0]) || "你好";
  const lines = [];
  for (const message of messages) {
    const role = String(message?.role || "user");
    const text = contentText(message);
    if (!text || !text.trim()) continue;
    if (role === "system") lines.push(`[系统指令] ${text}`);
    else if (role === "assistant") lines.push(`[助手之前的回复] ${text}`);
    else lines.push(text);
  }
  return lines.length > 0 ? lines.join("\n\n") : "你好";
}

// ── 随机串 ────────────────────────────────────────────────────

function randomUuid() {
  // UUID v4 形态（client_session_id 用）
  return crypto.randomUUID();
}

function randomHex(length) {
  // 随机十六进制串（sendmsg 的 v 字段用，上游实测 24 位）
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, length);
}

// ── 聊天主链路 ────────────────────────────────────────────────

/**
 * 聊天入口（双路径分流）。
 *
 * · 带 tools / 历史 tool_calls / tool 结果 → **原生 MCP connector 桥**
 *   （kuku-agent.js，桌面客户端形态）：模型发起的 tools/call 以标准
 *   OpenAI tool_calls 交回调用方本机执行——这是「沙盒运行」问题的正解。
 *   该路径在**网关内聚合**：上游三流消费完才返回，因此返回值是聚合后的
 *   JSON Response（非 SSE），与编排层的非流式聚合语义一致。
 * · 纯聊天 → 网页形态三步走（本文件原有路径），上游 SSE 原样透传。
 */
export async function callKukuChat({ token, bodyBuffer, modelId, accountId = "", persistFn }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const cookie0 = requireCookie(token);
  const knownIds = await kukuModelIds(cookie0, { accountId, persistFn }).catch(() => FALLBACK_MODEL_IDS);
  const model = resolveKukuModel(modelId || body?.model, knownIds);

  if (kukuNeedsAgentPath(body)) {
    return callKukuAgentChat({ cookie: cookie0, body, model, accountId, persistFn });
  }
  return callKukuPlainChat({ cookie: cookie0, body, model, accountId, persistFn });
}

/** agent 路径：网关内跑完一整轮 connector 桥，聚合为 OpenAI chat.completion。 */
async function callKukuAgentChat({ cookie: cookie0, body, model, accountId = "", persistFn }) {
  const cookie = effectiveKukuCookie(cookie0);
  const result = await nativeAgentTurn({
    cookieHeader: cookie,
    model,
    messages: Array.isArray(body?.messages) ? body.messages : [],
    tools: body?.tools,
    toolChoice: body?.tool_choice ?? null,
    parallelToolCalls: body?.parallel_tool_calls !== false,
  });
  const message = { role: "assistant", content: result.content || (result.calls.length > 0 ? null : "") };
  if (result.reasoning) message.reasoning_content = result.reasoning;
  if (result.calls.length > 0) {
    message.tool_calls = result.calls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  const usage = result.usage || {};
  return new Response(
    JSON.stringify({
      id: `chatcmpl-kuku-agent-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message,
          // 上游无显式 finish 时按有无调用给终态
          finish_reason: result.calls.length > 0 ? "tool_calls" : result.finish || "stop",
        },
      ],
      ...(Number.isFinite(usage.prompt_tokens) || Number.isFinite(usage.completion_tokens)
        ? {
            usage: {
              prompt_tokens: Number(usage.prompt_tokens) || 0,
              completion_tokens: Number(usage.completion_tokens) || 0,
              total_tokens: Number(usage.total_tokens) || (Number(usage.prompt_tokens) || 0) + (Number(usage.completion_tokens) || 0),
            },
          }
        : {}),
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

/**
 * 纯聊天路径：建会话（sendmsg）→ 分配算力（容错）→ 切会话（容错）→ SSE 流。
 *
 * 返回 fetch Response（上游 SSE 原样透传给编排层的聚合/转发层；
 * 上游流是普通 `data: {json}` 帧，OpenAI 转换见 kukuSseToOpenAI）。
 */
async function callKukuPlainChat({ cookie: cookie0, body, model, accountId = "", persistFn }) {
  const prompt = buildKukuPrompt(body?.messages);
  const triple = await ensureTokenTriple(cookie0, { accountId, ...(persistFn ? { persistFn } : {}) });
  // 三件套获取过程中可能已换发业务 STOKEN：后续步骤一律用治愈后的 Cookie
  const cookie = effectiveKukuCookie(cookie0);
  const query = `${WEB_QUERY}${tokenQuery(triple)}`;
  const headers = requestHeaders(cookie);

  // ① 建会话（sendmsg）→ {session_id, reply_id}
  // triple 在 query 与 client_added 两处都带真实值（上游据此做客户端形态校验）
  const csi = randomUuid();
  const showText = {
    skills: [],
    experts: [],
    model_name: model,
    model_display_name: model,
    think_mode: DEFAULT_THINK_MODE,
    richInputContent: [{ type: "text", text: prompt }],
    fileInfo: [],
  };
  const clientAdded = {
    client_session_id: csi,
    permission_type: 0,
    clienttype: 400,
    app_id: APP_ID,
    web: 1,
    channel: CHANNEL,
    version: "1.4.4",
    bdstoken: triple.bdstoken,
    uinfo: triple.uinfo,
    uk: triple.uk,
  };
  const sendMsgBody = {
    type: "message",
    sub_type: "chat_create",
    client_session_id: csi,
    session_id: "",
    uk: "",
    cid: 0,
    channel: CHANNEL_NAME,
    device_type: 400,
    created_at: Date.now(),
    msg_type: 1,
    sync_type: 0,
    sync_id: "",
    v: randomHex(24),
    data: {
      project_type: 1,
      text: prompt,
      rich_input_params: [
        { id: "textId", version: "1.0", type: "text", text: prompt, data: { content: prompt } },
      ],
      fsid: [],
      quotes: [],
      skills: [],
      experts: [],
      model_name: model,
      model_display_name: model,
      think_mode: DEFAULT_THINK_MODE,
      show_text: JSON.stringify(showText),
      premake_data: {},
      custom_instructions: "",
      memory_sign: true,
      skill_dig_sign: true,
      client_added: JSON.stringify(clientAdded),
    },
  };
  const sendMsg = await requestJson(`${BASE_URL}/wenchain/genflowpro/sendmsg?${query}`, {
    method: "POST",
    headers,
    body: JSON.stringify(sendMsgBody),
    timeoutMs: SESSION_TIMEOUT_MS,
  });
  if (!sendMsg.res.ok) throw translateHttpError(sendMsg.res.status, "sendmsg");
  const statusCode = Number(sendMsg.json?.status?.code);
  if (statusCode !== 0) {
    throw new Error(`KukuAI 建会话失败（status.code=${statusCode}：${sendMsg.json?.status?.msg || "未知错误"}）`);
  }
  const info = sendMsg.json?.data || {};
  const sessionId = String(info.session_id || "");
  const replyId = String(info.reply_id || "");
  if (!sessionId) {
    throw new Error("KukuAI 建会话返回缺少 session_id（上游响应异常）");
  }

  // ② 分配算力 + 切会话（容错：失败不阻断对话，浏览器也会调这两步）
  try {
    await requestJson(`${BASE_URL}/wenchain/genflow/idallochstr?${query}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ channel: CHANNEL_NAME, gen_type: 2 }),
      timeoutMs: SESSION_TIMEOUT_MS,
    });
  } catch {
    // idallochstr 失败（容错）
  }
  try {
    await requestJson(`${BASE_URL}/api/genflowpro/workspace/sessionswitch?${query}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session_id: sessionId, op: 1, full_access_enabled: 0 }),
      timeoutMs: SESSION_TIMEOUT_MS,
    });
  } catch {
    // sessionswitch 失败（容错）
  }

  // ③ SSE 流（getchatcontent）
  const payload = {
    project_type: 1,
    text: prompt,
    rich_input_params: [
      { id: "textId", version: "1.0", type: "text", text: prompt, data: { content: prompt } },
    ],
    fsid: [],
    quotes: [],
    skills: [],
    experts: [],
    model_name: model,
    model_display_name: model,
    think_mode: DEFAULT_THINK_MODE,
    show_text: JSON.stringify(showText),
    premake_data: {},
    custom_instructions: "",
    memory_sign: true,
    skill_dig_sign: true,
    session_id: sessionId,
    reply_id: replyId,
  };
  const res = await fetchWithHeadersTimeout(`${BASE_URL}/wenchain/genflowpro/sse/getchatcontent?${query}`, {
    method: "POST",
    headers: { ...headers, Accept: "text/event-stream" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const status = res.status;
    if (status === 401 || status === 403) {
      throw new Error(`KukuAI 登录态已失效，请重新登录或重新导入该账号（HTTP ${status}）`);
    }
    throw new Error(`KukuAI 返回 HTTP ${status}（对话）`);
  }
  return res;
}

/**
 * KukuAI SSE → OpenAI chat SSE（TransformStream）。
 *
 * 上游事件词表只有四类（认不得的忽略，与上游实测 一致）：
 *   TEXT_BLOCK_DELTA → delta.content（data.delta 增量）
 *   REPLY_END / DIALOGUE_END → finish_reason=stop + [DONE]
 *   ERROR → 终止流（已发内容保留——与上游实测 一致）
 */
export function kukuSseToOpenAI(stream, model) {
  if (!stream) return stream;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let buffer = "";
  let sawEnd = false;

  const chunkFrame = (delta, finishReason = null) => {
    const choice = { index: 0, delta, finish_reason: finishReason };
    return `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [choice],
    })}\n\n`;
  };

  const consumeEvent = (parsed) => {
    if (sawEnd) return ""; // 终态只处理一次（REPLY_END 后的 DIALOGUE_END 不再产帧）
    switch (parsed?.type) {
      case "TEXT_BLOCK_DELTA": {
        const delta = String(parsed?.data?.delta ?? "");
        return delta ? chunkFrame({ content: delta }) : "";
      }
      case "REPLY_END":
      case "DIALOGUE_END": {
        sawEnd = true;
        return chunkFrame({}, "stop") + "data: [DONE]\n\n";
      }
      case "ERROR": {
        // 上游 ERROR：终止流；已发内容保留，不再补 finish_reason
        sawEnd = true;
        return "data: [DONE]\n\n";
      }
      default:
        return "";
    }
  };

  return stream.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        if (sawEnd) return;
        buffer += decoder.decode(chunk, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const raw = buffer.slice(0, index + 2);
          buffer = buffer.slice(index + 2);
          let out = "";
          for (const line of raw.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              out += consumeEvent(JSON.parse(line.slice(6)));
            } catch {
              // 非 JSON 帧忽略（与上游实测 一致）
            }
          }
          if (out) controller.enqueue(encoder.encode(out));
        }
      },
      flush(controller) {
        // 上游没给过结束帧时补 [DONE]，保证客户端能收尾（与参考 finish 同语义）
        if (!sawEnd) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      },
    })
  );
}

// ── 模型目录（远程 /wenchain/genflowpro/model/list + 静态兜底）──

let remoteCatalog = { models: null, fetchedAt: 0 };
const CATALOG_TTL_MS = 10 * 60_000;

/** "0.16x" → 0.16；空串/非法 → null（前端显示「倍率未公布」）。 */
function parseCostRatio(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const match = text.match(/^(\d+(?:\.\d+)?)\s*x?$/i);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
}

/**
 * 解析 `data.model_list[]`。
 *
 * 2026-10-27 线上实拉确认的完整形状（早期只递归捞 model_name，把上游已给好的
 * **倍率 / 显示名 / 描述 / 会员标记**全丢了，面板上 13 个模型一律是裸 id 且
 * 「倍率未公布」）：
 *   { id, model_name, display_name, description, cost_ratio: "0.16x", vip_type: 0|1 }
 */
function parseModelList(json) {
  const list = Array.isArray(json?.data?.model_list) ? json.data.model_list : null;
  if (list) {
    const out = [];
    for (const item of list) {
      const id = String(item?.model_name || item?.modelName || item?.id || "").trim();
      if (!id) continue;
      const model = {
        id,
        name: String(item?.display_name || item?.displayName || id).trim() || id,
      };
      const ratio = parseCostRatio(item?.cost_ratio ?? item?.costRatio);
      if (ratio !== null) model.rateMultiplier = ratio;
      const desc = String(item?.description || "").trim();
      if (desc) model.desc = desc;
      // vip_type=1：会员专属（免费额度未必覆盖），单独标记给前端
      if (Number(item?.vip_type) === 1) model.vipOnly = true;
      out.push(model);
    }
    if (out.length > 0) return out;
  }
  // 结构不认识 → 宽松兜底：至少把 model_name 捞出来
  const names = [];
  collectModelNames(json?.data || {}, names);
  return [...new Set(names)].map((name) => ({ id: name, name }));
}

/** 宽松提取模型名集合（响应结构未公开，递归找 model_name / modelName / modelId）。 */
function collectModelNames(value, out) {
  if (Array.isArray(value)) {
    for (const item of value) collectModelNames(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const lower = key.toLowerCase();
      if (
        (lower === "model_name" || lower === "modelname" || lower === "modelid") &&
        typeof child === "string" &&
        child.trim()
      ) {
        out.push(child.trim());
        continue;
      }
      collectModelNames(child, out);
    }
  }
}

/**
 * 远程模型目录（带会话三件套）。
 *
 * 实测：路径是 `model/list`（旧路径 `model_list` 已废弃返回 404）；
 * 响应是顶层 `{status, data}` 包络（判据在 status.code，不是 errno）。
 */
export async function kukuModels(token, { accountId = "", persistFn } = {}) {
  const cookie0 = requireCookie(token);
  const triple = await ensureTokenTriple(cookie0, { accountId, ...(persistFn ? { persistFn } : {}) });
  const cookie = effectiveKukuCookie(cookie0);
  const query = `${WEB_QUERY}${tokenQuery(triple)}`;
  const url = `${BASE_URL}/wenchain/genflowpro/model/list?${query}`;
  const { res, json } = await requestJson(url, {
    headers: requestHeaders(cookie),
    timeoutMs: 10_000,
  });
  if (!res.ok) throw translateHttpError(res.status, "模型目录");
  const code = Number(json?.status?.code);
  if (code !== 0) {
    throw new Error(`KukuAI 模型目录接口失败（status.code=${code}：${json?.status?.msg || "未知错误"}）`);
  }
  const models = parseModelList(json);
  if (models.length === 0) {
    // 认不出结构 → 回落静态兜底（保底：至少 auto 可用）
    return FALLBACK_MODEL_IDS.map((name) => ({ id: name, name }));
  }
  remoteCatalog = { models, fetchedAt: Date.now() };
  return models;
}

/** 当前已知模型 id（远程优先、静态兜底），供 resolveKukuModel 用。 */
async function kukuModelIds(cookie, { accountId = "", persistFn } = {}) {
  const now = Date.now();
  if (remoteCatalog.models && now - remoteCatalog.fetchedAt < CATALOG_TTL_MS) {
    return remoteCatalog.models.map((m) => m.id);
  }
  try {
    const triple = await ensureTokenTriple(cookie, { accountId, ...(persistFn ? { persistFn } : {}) });
    const query = `${WEB_QUERY}${tokenQuery(triple)}`;
    const { res, json } = await requestJson(`${BASE_URL}/wenchain/genflowpro/model/list?${query}`, {
      headers: requestHeaders(effectiveKukuCookie(cookie)),
      timeoutMs: 10_000,
    });
    if (!res.ok || Number(json?.status?.code) !== 0) return FALLBACK_MODEL_IDS;
    const names = [];
    collectModelNames(json?.data || {}, names);
    const models = [...new Set(names)].map((name) => ({ id: name, name }));
    if (models.length > 0) {
      remoteCatalog = { models, fetchedAt: now };
      return models.map((m) => m.id);
    }
  } catch {
    // 目录拉取失败不阻断对话，回落静态兜底
  }
  return FALLBACK_MODEL_IDS;
}

// ── 余额（/bizapi/gfpro/getgfvipremain）───────────────────────

/**
 * 积分余额。
 *
 * 实测（2026-10-07 真实凭证实测，与 Go 参考逐字段对读）：
 *   - query 按客户端形态带 channel/clienttype/version（**不认 app_id**，
 *     上游实测 明确删掉它）；
 *   - 响应是顶层包络 `{status:{code}, data:{list:[…]}}`（判据 status.code===0，
 *     不是双层 data.status——初版按双层解析就是「status.code=-1：未知错误」的根因）；
 *   - 积分取 list 里 assetName=="token" 的 totalPoint（字符串），找不到回落第一项。
 */
export async function kukuBalance(token) {
  try {
    const cookie = effectiveKukuCookie(requireCookie(token));
    const query = `channel=${CHANNEL}&clienttype=400&version=1.4.4`;
    const url = `${BASE_URL}/bizapi/gfpro/getgfvipremain?${query}`;
    const { res, json } = await requestJson(url, {
      headers: requestHeaders(cookie),
      timeoutMs: 15_000,
    });
    if (!res.ok) throw translateHttpError(res.status, "积分查询");
    const code = Number(json?.status?.code);
    if (code !== 0) {
      const message = json?.status?.msg || "未知错误";
      if (res.status === 401 || res.status === 403) {
        throw new Error(`KukuAI 登录态已失效，请重新登录或重新导入该账号（HTTP ${res.status}）`);
      }
      throw new Error(`KukuAI 积分查询失败（status.code=${code}：${message}）`);
    }
    const list = Array.isArray(json?.data?.list) ? json.data.list : [];
    const tokenItem =
      list.find((item) => item?.assetName === "token") || list[0] || null;
    // totalPoint 是字符串（"1234"），必须同时接受数字形态
    const raw = tokenItem?.totalPoint;
    const available = raw == null || raw === "" ? null : Number(raw);
    return {
      available: Number.isFinite(available) ? available : null,
      raw: list,
    };
  } catch (err) {
    return { error: err.message || "余额查询失败" };
  }
}

// ── 签到（freepoint 每日任务领取）─────────────────────────────

// 每日可自助完成的任务（INVITE_VISIT / INVITE_DOWNLOAD 要真实受邀人，
// 接口上强领只会失败，不进领取清单——kuku2api 同款取舍）
const DAILY_TASKS = [
  ["LOGIN", "每日登录"],
  ["CHAT", "完成一次对话"],
];

/**
 * 每日签到：freepoint 活动面板 + taskComplete 领取。
 *
 * 实测要点（2026-10-08 真实凭证实测）：
 *   - homenew 的任务状态 FINISHED / UNFINISHED，claimable_point 恒 0，
 *     **不能拿它当领取门槛**（「完成一次对话」UNFINISHED 照样领到 +50）；
 *   - taskComplete 幂等：重复领返回 SUCCESS + reward_point=0（或
 *     BADGE_ALREADY_RECEIVED），「已领过」不算失败；
 *   - taskComplete 是 x-www-form-urlencoded 表单（task_type=LOGIN|CHAT）。
 *
 * 注意：freepoint 是业务接口，与 userreport 同一道会话门（errno=-6 就是
 * 登录态问题）——若 Cookie 的 STOKEN 不是 genflowpro 作用域会在这里报 401。
 *
 * ── 会话前提（对齐上游，
 * 2026-10-26 修复：此前直接打 freepoint，网页登录 Cookie 的通行证级 STOKEN
 * 过不了业务校验，症状正是「余额 status.code=0 正常、freepoint errno=-6」）──
 * 签到这类接口不经过 userreport 的 -6 自愈路径，必须先主动换发一次
 * genflowpro STOKEN：有 PTOKEN 且本机引擎可用时拿到业务 STOKEN，换发成功
 * 则把结果落 healedByOriginal（与 ensureTokenTriple 的自愈同一落点，登录
 * 收尾与后续链路都会用到）并改用治愈后的 Cookie；换发失败按原 Cookie 继续
 * （best-effort，不阻断签到）。不调 ensureTokenTriple——上游实测 签到前只做
 * with_business_stoken，不取会话三件套。
 */
export async function kukuCheckin(token, { accountId = "", persistFn = defaultPersistHealedKukuCookie } = {}) {
  try {
    const cookie0 = requireCookie(token);
    // ⓪ 换发业务 STOKEN（best-effort，镜像 credentials::with_business_stoken）
    const healed = await healKukuCookieImpl(cookie0);
    if (healed?.exchanged && healed.cookie && healed.cookie !== cookie0) {
      healedByOriginal.set(cookie0, healed.cookie);
      // 与 ensureTokenTriple 的自愈同一落点：新 Cookie 也写回账号（落盘失败只记日志）
      if (accountId) persistHealedKukuCookie(accountId, healed.cookie, { persistFn }).catch(() => {});
    }
    const cookie = healed?.cookie || cookie0;
    const headers = {
      ...requestHeaders(cookie),
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    };

    // ① 任务面板：先探一次会话（freepoint 与 userreport 同一道门）
    const panelUrl = `${BASE_URL}/api/genflowpro/freepoint/homenew?${WEB_QUERY}`;
    const panel = await requestJson(panelUrl, { headers, timeoutMs: 30_000 });
    if (!panel.res.ok) throw translateHttpError(panel.res.status, "freepoint 面板");
    const panelErrno = Number(panel.json?.errno);
    if (panelErrno !== 0) {
      const message = panel.json?.show_msg || panel.json?.errmsg || "未知错误";
      if (panelErrno === -6) {
        throw new Error(
          "KukuAI 签到失败（freepoint errno=-6）：登录态未通过业务会话校验——请重新登录该账号"
        );
      }
      throw new Error(`KukuAI 签到失败（freepoint errno=${panelErrno}：${message}）`);
    }

    // ② 逐个领取。单个任务失败只记日志继续（一个任务被风控不该拖垮另一个）
    const newly = [];
    let alreadyClaimed = false;
    let total = 0;
    for (const [taskType, taskLabel] of DAILY_TASKS) {
      const url = `${BASE_URL}/api/genflowpro/freepoint/taskComplete?${WEB_QUERY}`;
      // 表单值是常量（LOGIN / CHAT），不含需要百分号编码的字符，k=v 直接拼
      let value;
      try {
        const claim = await requestJson(url, {
          method: "POST",
          headers,
          body: `task_type=${taskType}`,
          timeoutMs: 30_000,
        });
        if (!claim.res.ok) throw translateHttpError(claim.res.status, `taskComplete ${taskType}`);
        value = claim.json;
      } catch (err) {
        console.warn?.(`[KukuAI] 「${taskLabel}」领取失败：${err.message || err}`);
        continue;
      }
      const errno = Number(value?.errno);
      if (errno !== 0) {
        const message = value?.show_msg || value?.errmsg || "未知错误";
        console.warn?.(`[KukuAI] 「${taskLabel}」领取失败（errno=${errno}：${message}）`);
        continue;
      }
      const status = String(value?.data?.complete_status || "");
      const reward = Number(value?.data?.reward_point) || 0;
      if (status.toUpperCase() === "SUCCESS" && reward > 0) {
        newly.push(`${taskLabel}+${reward}`);
        total += reward;
      } else {
        // SUCCESS + reward_point=0（重复领取）或非 SUCCESS（已领标记）：
        // 都是「今天已经领过」，不算失败（幂等）
        alreadyClaimed = true;
      }
    }

    if (newly.length > 0) {
      return {
        status: "checked-in",
        message: `签到完成：${newly.join("、")}（共 +${total}）`,
        points: total,
      };
    }
    if (alreadyClaimed) {
      return { status: "already", message: "今日积分已领过（任务接口幂等，无新增）" };
    }
    return { status: "no-activity", message: "本次没有可领取的每日任务（活动可能未开始或已结束）" };
  } catch (err) {
    return { status: "failed", message: err.message || "KukuAI 签到失败" };
  }
}
