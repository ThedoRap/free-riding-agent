import { createHash, randomBytes, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { jwtExpSeconds } from "../util/token.js";

/**
 * AutoClaw（云龙虾 / 智谱云沙箱）接入。
 * - CN 基址：https://autoglm-acceleration-api.zhipuai.cn
 * - Global 基址：https://autoglm-api.autoglm.ai
 * - 登录：CN 手机验证码；Global 手动导入 accessToken
 * - 聊天：官方代理 /autoclaw-proxy/proxy/autoclaw/chat/completions（**路径里没有 /v1**）
 * - 签到：/autoclaw-proxy/proxy/autoclaw-task-complete
 * - 活动福利触发：POST /userapi/v1/user-info（见 autoclawTriggerLoginActive）
 * - 余额：/agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw
 */

const APP_ID = "100003";
const APP_SECRET = "38d2391985e2369a5fb8227d8e6cd5e5";
/** userapi（签名头那一路）的版本号。 */
const CLIENT_VER = "1.18.5";
/** 聊天路的版本号：与 userapi 是两个不同常量（上游实测 DESKTOP_APP_VERSION）。 */
const CHAT_CLIENT_VER = "1.17.8";
const BASES = {
  "autoclaw-cn": "https://autoglm-acceleration-api.zhipuai.cn",
  "autoclaw-global": "https://autoglm-api.autoglm.ai",
};
const PATHS = {
  sendCode: "/userapi/v1/agent-send-code",
  login: "/userapi/v1/agent-login/",
  refresh: "/userapi/v1/refresh",
  // 旧版刷新：refresh 返回 400002 时的降级路径
  agentRefresh: "/userapi/v1/agent-refresh",
  userInfo: "/userapi/v1/user-info",
  wallets: "/agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw",
  ledgers: "/agent-assetmgr/api/v1/ledgers_std?asset_type=point&wallet_type=all&cursor=&page_size=50&flow_direction=income",
  taskComplete: "/autoclaw-proxy/proxy/autoclaw-task-complete",
  // 聊天路径没有 /v1（上游实测 与客户端一致）。多带 /v1 会 404。
  chat: "/autoclaw-proxy/proxy/autoclaw/chat/completions",
  models: "/autoclaw-proxy/proxy/autoclaw/v1/models",
  modelConfig: "/autoclaw-proxy/proxy/autoclaw-model-config",
};

/**
 * 静态模型路由表：目录 id → 完整路由 ID（带通道前缀）。
 *
 * 上游按 `X-Request-Model` 选通道（`zaicoding_` = Coding Plan、`zai_` = 普通），
 * 而 `body.model` 必须是**剥掉前缀**的 id。两者发同一个值会选错计费通道。
 * 上游实测 按「实际客户端模型选择器当前提供的模型」收敛为两个——其余条目在
 * 软件里已下架，网关能广告的模型不应比真实客户端能选的更多。
 */
const MODEL_ROUTES = {
  "glm-5.3": "zaicoding_glm-5.3",
  "glm-5.3-flash": "zai_glm-5.3-flash",
};
const DEFAULT_ROUTE = "zai_auto";
const KNOWN_ROUTE_PREFIXES = ["zaicoding_", "zai_"];
/** 合法路由 ID 形态：`x_yyy`（如 zai_auto、zaicoding_glm-5.3）。 */
const ROUTE_ID_PATTERN = /^[a-z]+_[A-Za-z0-9._-]+$/;

/**
 * 解析模型路由：客户端给的模型名 → { routeModelId, bodyModelId }。
 *
 * 三档：静态表命中 → 显式路由写法（剥前缀）→ 其它合法路由 ID 透传；
 * 都不匹配回落 `zai_auto`（让服务端自动选型），不报错。
 */
export function resolveAutoclawRoute(requested) {
  const raw = String(requested || "").trim();
  if (!raw) return { routeModelId: DEFAULT_ROUTE, bodyModelId: DEFAULT_ROUTE };
  const hit = MODEL_ROUTES[raw];
  if (hit) return { routeModelId: hit, bodyModelId: stripRoutePrefix(hit) };
  if (ROUTE_ID_PATTERN.test(raw)) {
    return { routeModelId: raw, bodyModelId: stripRoutePrefix(raw) };
  }
  return { routeModelId: DEFAULT_ROUTE, bodyModelId: DEFAULT_ROUTE };
}

/** `zaicoding_glm-5.3` → `glm-5.3`。顺序有意义：先试长前缀，否则会剥成 `coding_glm-5.3`。 */
export function stripRoutePrefix(routeId) {
  for (const prefix of KNOWN_ROUTE_PREFIXES) {
    if (String(routeId).startsWith(prefix)) return String(routeId).slice(prefix.length);
  }
  return String(routeId);
}

function baseFor(providerId) {
  const base = BASES[providerId] || BASES["autoclaw-cn"];
  return base;
}

function bearer(token) {
  const value = String(token || "").trim();
  return /^bearer\s+/i.test(value) ? value : `Bearer ${value}`;
}

function sign(ts) {
  // 上游协议固定使用 MD5 做请求签名，不能替换为 SHA-256；
  // 它只用于通过 AutoClaw 的接口校验，不承担本地密码/完整性保护职责。
  return createHash("md5").update(`${APP_ID}&${ts}&${APP_SECRET}`).digest("hex");
}

/**
 * userapi 签名头（注册/登录/刷新/user-info/资产这类控制面接口用）。
 * 上游按 `X-Auth-Sign = MD5("{appid}&{秒级时间戳}&{secret}")` 校验，缺一即 400002。
 *
 * 头表上游约束（userapi 域）：这条链路
 * **保留** `X-Harness-Type: zcode` —— 它与聊天路刻意不一致：转发路 2026-09-22
 * 起对该头区别对待（403 pay-view / 406），userapi 域当天实测带着照常 200，且它与
 * X-Auth-Sign 一起构成官方客户端指纹。
 */
function signedHeaders(token = null) {
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = {
    "Content-Type": "application/json",
    Accept: "*/*",
    "X-Version": CLIENT_VER,
    "X-Product": "autoclaw",
    "X-Client-Type": "pc",
    "X-Harness-Type": "zcode",
    "X-Tm": platformTm(),
    "X-Lang": "zh-CN",
    "X-Channel": "official",
    "X-Auth-Appid": APP_ID,
    "X-Auth-TimeStamp": ts,
    "X-Auth-Sign": sign(ts),
    "X-Trace-Id": randomUUID(),
  };
  if (token) headers.Authorization = bearer(token);
  return headers;
}

/**
 * 平台标识：上游只认官方桌面端存在的平台。
 * 实测（上游实测 二分结论）：上游只拒绝**恰好等于 `linux`** 的值，
 * `win` / `mac` / `windows` / 不带该头都放行；被绑为 Windows 的账号收到
 * `linux` 一律 403。因此这里按运行平台给值，Linux 服务器上也给 `win`
 * （网关不是官方客户端，报 linux 会被风控直接拒）。
 */
function platformTm() {
  if (process.platform === "darwin") return "mac";
  return "win";
}

/**
 * 聊天路的品牌头。
 *
 * 与 userapi 的签名头**不是同一套**：聊天路没有 X-Auth-* 签名，认证头名是
 * `X-Authorization`（不是 Authorization）。另外绝不能带 `X-Harness-Type: zcode`
 * ——带上会得 403 pay-view 或 406。
 */
function chatHeaders(token, routeModelId) {
  return {
    "Content-Type": "application/json",
    // 源实现给的是 Accept: */*，不是 text/event-stream（要不要流式由 body.stream 决定）
    Accept: "*/*",
    "X-Product": "autoclaw",
    "X-Client-Type": "pc",
    "X-Tm": platformTm(),
    "X-Version": CHAT_CLIENT_VER,
    "X-Lang": "zh-CN",
    "X-Channel": "official",
    "x_trace_id": "autoclaw-desktop",
    "X-Authorization": bearer(token),
    "X-Request-Id": randomUUID(),
    "X-Request-Model": routeModelId,
  };
}

/** max_tokens 下限：30~8192 的小正整数会被上游预校验拒成 406 空响应体。 */
const MAX_TOKENS_FLOOR = 10_000;

/** 抬到下限（不传或已够大就原样）。`max_completion_tokens` 不参与，一字不动。 */
function normalizeMaxTokens(body) {
  const value = Number(body?.max_tokens);
  if (!Number.isFinite(value) || value <= 0) return;
  if (value < MAX_TOKENS_FLOOR) body.max_tokens = MAX_TOKENS_FLOOR;
}

/**
 * 首条 system 消息前置 OpenClaw 身份前缀（上游 2026-09-22 起的硬要求）。
 *
 * 实测形状：身份句 + 空行 + `## Tooling` 段 → 200；
 * 只有身份句没有 Tooling 段 → 403 pay-view；中性句 / 无 system → 406 空体。
 * 因此前缀必须带 Tooling 段；外来 harness 身份句（ZCode / Claude Code /
 * Codex / DeepSeek Harness…）也要改写成中性说法——「身份句 + 外来句」→ 406。
 */
const OPENCLAW_IDENTITY_LINE = "You are a personal assistant running inside OpenClaw.";
const OPENCLAW_IDENTITY_PREFIX =
  `${OPENCLAW_IDENTITY_LINE}\n\n` +
  "## Tooling\n" +
  "Available tools are policy-filtered. Names are case-sensitive; call exactly as listed.";

/**
 * 外来 harness 身份句 → 中性说法（改写表，**长的在前**；逐字上游约束。顺序纪律与原版一致：
 * 短的在前会把长匹配串切碎（先命中 `You are ZCode` 就再也匹配不到
 * `You are ZCode, an interactive coding agent`）。每条替换串都**不含产品名**：
 * 闸门拦的是产品名本身。匹配忽略 ASCII 大小写（闸门自己就是大小写不敏感的，
 * 国际版实测把 DeepSeek 里的 e 写成 E 仍 406），替换正文里的**所有**出现位置。
 */
const FOREIGN_IDENTITY_REWRITES = [
  ["You are ZCode, an interactive coding agent", "You are an interactive coding agent"],
  ["You are a coding agent running in the Codex CLI tool", "You are a coding agent running in a terminal CLI tool"],
  ["You are a coding agent running in the Codex CLI", "You are a coding agent running in a terminal CLI"],
  ["You are running as a coding agent in the Codex CLI", "You are running as a coding agent in a terminal CLI"],
  // Claude Code 的整句是 "You are Claude Code, Anthropic's official CLI tool for
  // Claude."；只改到「You are Claude Code」为止，后面的产品说明原样保留（同原版）。
  ["You are Claude Code", "You are a coding assistant"],
  ["You are ZCode", "You are an interactive coding agent"],
  ["You are an AI agent powered by DeepSeek Harness", "You are an AI agent powered by a local coding harness"],
  // 放最后：它最短、最通用（新版 Codex 的首句就是它），必须让上面那些更长的
  // Codex 句式先有机会命中。
  ["You are Codex", "You are a coding agent"],
];

/** 大小写不敏感的全量替换。 */
function replaceAllIgnoreCase(text, from, to) {
  const rest = String(text || "");
  const lower = rest.toLowerCase();
  const needle = from.toLowerCase();
  if (!lower.includes(needle)) return rest;
  let out = "";
  let i = 0;
  for (let hit = lower.indexOf(needle); hit >= 0; hit = lower.indexOf(needle, i)) {
    out += rest.slice(i, hit) + to;
    i = hit + needle.length;
  }
  return out + rest.slice(i);
}

/**
 * 形状兜底（**全文任意位置**，2026-10-26 二分实测锁定闸门形态）：
 *   - 闸门是「You are <产品名>」的**字面**黑名单，扫 system **全文**而不只首行
 *     ——`You are Hermes Agent, built by Nous Research…` 藏在 system 中段照样
 *     406（真实抓包回归）；黑名单随上游迭代增长（实测已含 ZCode / Claude Code /
 *     Codex / DeepSeek Harness / Hermes Agent），字面表永远追不完。
 *   - 放行形态实测：中性句（You are a helpful assistant.）、泛化 You are 句、
 *     产品名在句中的变体（You are an interactive ZCode agent）、纯提及（与
 *     ZCode 兼容）、不在黑名单上的产品名（You are QoderByte…）。
 *   - 因此兜底按**形状**：行内「You are 」后紧跟**大写词**（产品名形态，小写
 *     续词 a/an/the/operating/powered… 的中性句不误伤）即视为身份句。
 *     整行以它开头 → 整行删除；藏在行中段 → 该句替换为中性说法。
 *     删除而非替换成 OpenClaw 身份句：正文以身份句开头会跳过 Tooling 前缀
 *     注入，变成「身份句无 Tooling 段」→ 403 pay-view。
 */
function stripForeignIdentityForm(text) {
  const lines = String(text || "").split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const marker = line.match(/you\s+are\s+(\S)/i);
    // 小写续词（You are a/an/operating/powered…）不是身份句形态，保留
    if (!marker || !/[A-Z]/.test(marker[1])) continue;
    changed = true;
    if (/^\s*you\s+are\s+/i.test(line)) {
      lines[i] = "";
    } else {
      // 行中段：只替换身份句到句末标点（或行尾），同行的其它内容保留。
      // 「you are」大小写不敏感定位、产品字母保持原样判定，一个正则做不到两者。
      const at = line.search(/you\s+are\s+/i);
      const rest = line.slice(at);
      const end = rest.search(/[.!?]/);
      const span = end >= 0 ? rest.slice(0, end + 1) : rest;
      lines[i] = line.slice(0, at) + "You are a coding assistant." + line.slice(at + span.length);
    }
  }
  return changed ? lines.join("\n") : text;
}

/** 清外来身份句：改写表（已知字面，全文替换）→ 形状兜底（未知产品名，全文扫描）。 */
function rewriteForeignIdentity(text) {
  let out = String(text || "");
  for (const [from, to] of FOREIGN_IDENTITY_REWRITES) {
    out = replaceAllIgnoreCase(out, from, to);
  }
  return stripForeignIdentityForm(out);
}

export function normalizeAutoclawPrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (!messages || !messages.length) return;
  // 后续 system/developer 消息里也可能藏着外来身份句（多段 system 的 harness），
  // 一并改写；数组形态（多 part）的文本 part 逐个改写，不能整条跳过。
  for (const m of messages) {
    if (!m || typeof m !== "object" || (m.role !== "system" && m.role !== "developer")) continue;
    m.role = "system";
    if (typeof m.content === "string") {
      m.content = rewriteForeignIdentity(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part === "object" && typeof part.text === "string") {
          part.text = rewriteForeignIdentity(part.text);
        }
      }
    }
  }
  const first = messages[0];
  if (!first || typeof first !== "object") return;
  if (first.role === "system") {
    if (typeof first.content !== "string") {
      if (Array.isArray(first.content)) {
        first.content = first.content.filter((p) => p?.type === "text").map((p) => p.text || "").join("");
      } else {
        first.content = "";
      }
    }
    first.content = rewriteForeignIdentity(first.content).replace(/^\s+/, "");
    // 已带身份句（幂等重入）就保持原位不重复前置
    if (!first.content.startsWith(OPENCLAW_IDENTITY_LINE)) {
      first.content = `${OPENCLAW_IDENTITY_PREFIX}\n\n${first.content}`;
    }
    return;
  }
  messages.unshift({ role: "system", content: OPENCLAW_IDENTITY_PREFIX });
}

/**
 * 从任意种子派生一个**确定性的**设备 id（32 位）。
 *
 * ⚠️ 注意长度：这里刻意是 32 位，与官方客户端的 64 位形态不同。
 *   它只用于「没有 meta.deviceId 时的续期/查询兜底」——
 *   那种场景上游不校验 device 与 state 的绑定，所以短一点无害。
 *
 *   **登录流程不能用它**：OAuth 的 device_id 会与返回的 state 绑定
 *   （state 里带 `dh` = 64 位 device 的哈希），提交 32 位会让回跳换码失败，
 *   上游只回一句「抱歉,登录失败,请重新尝试」。登录用 newDeviceId()。
 */
function deviceIdFor(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 32);
}

/**
 * 业务码 → 错误。上游用 410000 / 400000 表示「登录态失效」，
 * 上层据此把账号标记为 credential_invalid，而不是当成普通失败重试。
 */
class AutoclawAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "AutoclawAuthError";
    this.code = "credential_invalid";
  }
}

const AUTH_LOST_CODES = new Set([400000, 410000, 401]);

function envelope(json, fallback = "AutoClaw 请求失败") {
  if (json && json.code != null && Number(json.code) !== 0) {
    const code = Number(json.code);
    const message = json.msg || json.message || fallback;
    if (AUTH_LOST_CODES.has(code)) throw new AutoclawAuthError(`AutoClaw ${message}`);
    const err = new Error(`AutoClaw ${message}`);
    err.upstreamCode = code;
    throw err;
  }
  return json?.data ?? json;
}

async function requestJson(url, { method = "GET", token = null, body = null, timeoutMs = 20_000, loginErrors = false } = {}) {
  const res = await directFetch(url, {
    method,
    headers: signedHeaders(token),
    ...(body == null ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const message = json?.msg || json?.message || `HTTP ${res.status}`;
    throw new Error(`AutoClaw ${message}`);
  }
  // 登录域：业务码翻成人话（login.rs::describe_login_error 同款码表）。
  // 上游的 400001 对用户没有指导意义，也分不清是哪个字段不对。
  if (loginErrors && json && json.code != null && Number(json.code) !== 0) {
    const code = Number(json.code);
    throw new Error(describeLoginError(code, json.msg || json.message || ""));
  }
  return envelope(json);
}

/**
 * 手机号归一化（上游约束 * 前缀，要求 11 位、`1[2-9]` 开头。400001 是不指明字段的参数错误，先在网关把
 * 常见输入形态吃掉，别让 `+86` 和空格原样上游拒。
 */
function normalizePhone(raw) {
  const digits = String(raw || "")
    .split("")
    .filter((ch) => !/\s|-/.test(ch))
    .join("");
  const stripped = digits.replace(/^\+86/, "").replace(/^86(?=\d{11}$)/, "");
  if (stripped.length === 11 && /^1[2-9]\d{9}$/.test(stripped)) return stripped;
  return null;
}

/** 验证码归一化（照抄 login.rs::normalize_code）：6 位数字 → JSON 数字。
 * 上游要求 body.code 是数字：字符串 "123456" 稳定 400001（实测），数字才是
 * 真正的验证码校验（错误时 630202）。 */
function normalizeCode(raw) {
  const value = String(raw ?? "").trim();
  if (!/^\d{6}$/.test(value)) return null;
  return Number(value);
}

/** 业务码 → 用户能看懂的原因（照抄 login.rs::describe_login_error 的码表）。
 * 400001 是「参数错误」，不是「验证码不正确」——混着译会把排查方向带偏。 */
function describeLoginError(code, upstreamMsg) {
  const msg = String(upstreamMsg || "").trim();
  switch (code) {
    case 400001: return "请求参数有误，请检查手机号与验证码格式后重试";
    case 630202: return "验证码不正确，请检查后重试";
    case 630101: return "获取验证码过于频繁，请稍后再试";
    case 410000:
    case 400000: return "登录态已失效，请重新登录";
    case 400002: return "请求签名校验失败（本机时钟可能有偏差），请校准系统时间后重试";
    // ★ 2026-11-22 新增：OAuth 第②步的两个误导性错误码。
    //
    //   实测（浏览器里走完整流程）：「带假值/不被认可的验证码」上游回
    //   `630014 审核失败`，而原始文案只有「抱歉,审核失败,请重新尝试」——
    //   用户完全不知道该怎么办，也不知道是哪一步错了。
    //
    //   真实原因通常有两类，都必须说清楚：
    //     ① 验证码 param 已过期（阿里云 verifyParam 实际 TTL 约 2 分钟）；
    //     ② 阿里云验证码的 sceneId 绑定了**域名白名单**——用 IP:端口 访问
    //        控制台时，浏览器侧能过滑块，但上游不认这个来源。
    //   第②类尤其重要：用户会反复重试滑块，以为是随机失败。
    // 630014 实测有三种触发：验证码 param 过期（约 2 分钟）、param 是假值、
    // 以及「拿到的 param 与本次 device_id 不配套」。原始文案只有
    // 「抱歉,审核失败,请重新尝试」—— 完全不可分辨，所以这里把三条都列出来。
    case 630014: return "上游审核验证码失败（630014）。请重试一次滑块：验证码约 2 分钟有效，过期即失败；若反复失败，检查是否在同一个弹层里多次点了按钮（重复初始化会让弹窗被重建、拿到的参数失效）";
    case 631002: return "上游要求携带验证码参数（当前版本已停止服务）。请先完成滑块验证再点提交";
    default: return msg ? `登录失败：${msg}` : `登录失败（上游 code=${code}）`;
  }
}

/** 新设备 id（照抄 login.rs::new_device_id：32 字节随机 → 64 位十六进制）。 */
function newDeviceId() {
  return randomBytes(32).toString("hex");
}

/**
 * access token 的**真实**剩余寿命（秒），供落库算 expiresAt。
 *
 * ── 为什么不能写死 28 天/7 天 ────────────────────────────────
 * 上游下发的 access_token 是 JWT，payload 的 exp = iat + 24h（线上 12 个账号
 * 全部如此）。原先三处登录/续期返回 `expiresIn: 28 * 24 * 3600`（OAuth 路径
 * 7 天），库里记的到期时间比真实过期晚 6～27 天 —— 于是后台续期任务「距到期
 * 不足 24 小时才刷」对 AutoClaw 永不成立，额度查询直接拿过期 token 打上游，
 * 回「用户未登录，请重新登录」。寿命必须从 token 本身读，不能靠渠道常量。
 *
 * ── 口径 ────────────────────────────────────────────────────
 * JWT 且 payload 有数值 exp → `exp - now/1000 - 60`（60 秒余量，最小 60）：
 * 余量是为了让续期/查询在「马上要过期」的那一分钟之前就动手，而不是卡在
 * 上游时钟与本地时钟的边界上。解析失败（非 JWT / 没有 exp / exp 非法）→
 * 返回 `fallbackSeconds`（各调用点原有的固定常量），不抛错 —— 老版本账号
 * 若拿到不透明串仍要能落库。
 *
 * 上游登录/续期响应里**没有**可用的 `expires_in`/`expiresAt` 字段（grep 全仓
 * 参考实现与本文件均无），所以不做字段猜测，只认 JWT exp。
 */
export function autoclawTokenLifetimeSeconds(accessToken, { now = Date.now(), fallbackSeconds = null } = {}) {
  const jwtExp = jwtExpSeconds(accessToken);
  if (!jwtExp) return fallbackSeconds;
  // exp 已过 / 剩余不足 1 分钟：给 60 秒下限，让调用方仍然算出一个「马上过期」
  // 的到期时刻（sealOAuth 会按它落库），而不是 0 或负数。
  return Math.max(60, jwtExp - Math.floor(now / 1000) - 60);
}

export async function autoclawSendSms(phone) {
  const value = normalizePhone(phone);
  if (!value) throw new Error("请填写 11 位中国大陆手机号");
  const deviceId = newDeviceId();
  const payload = await requestJson(`${baseFor("autoclaw-cn")}${PATHS.sendCode}`, {
    method: "POST",
    loginErrors: true,
    body: { phone: value, source_id: "autoclaw", device_id: deviceId },
  });
  // code=0 但 data.result 假也算失败（源实现同判据）
  const delivered = payload?.result === true;
  if (!delivered) throw new Error("验证码发送失败，请稍后重试");
  // deviceId 由调用方（面板）持有并在登录时原样带回 —— 上游把设备与验证码会话
  // 关联，两次用不同的 device_id 会让「刚发的码」配不上「正在登录的设备」。
  return { deviceId };
}

export async function autoclawVerifySms(phone, code, deviceId) {
  const value = normalizePhone(phone);
  if (!value) throw new Error("请填写 11 位中国大陆手机号");
  const codeValue = normalizeCode(code);
  if (codeValue == null) throw new Error("请填写 6 位数字验证码");
  // 沿用发码时的 device_id（面板从 send 响应带回）；没带上就现生成一个——
  // 上游接受这种「新设备直接登录」的形态（login.rs 同款兜底）
  const device = String(deviceId || "").trim() || newDeviceId();
  const data = await requestJson(`${baseFor("autoclaw-cn")}${PATHS.login}`, {
    method: "POST",
    loginErrors: true,
    body: {
      phone: value,
      code: codeValue,
      platform: "web",
      source_id: "autoclaw",
      device_id: device,
    },
  });
  const accessToken = data?.access_token || data?.accessToken || data?.token;
  if (!accessToken) throw new Error("AutoClaw 登录响应里没有 access_token");
  return {
    provider: "autoclaw-cn",
    accessToken: String(accessToken),
    refreshToken: data?.refresh_token ? String(data.refresh_token) : null,
    // 真实寿命取自 token 的 exp；不透明串（老版本）仍按原有 28 天兜底
    expiresIn: autoclawTokenLifetimeSeconds(accessToken, { fallbackSeconds: 28 * 24 * 3600 }),
    label: String(data?.user_name || data?.userName || value),
    meta: {
      deviceId: device,
      uid: data?.user_id != null ? String(data.user_id) : null,
      loginVia: "sms",
      realm: "cn",
    },
  };
}

export async function autoclawRefresh(providerId, refreshTokenValue, meta = {}) {
  const base = baseFor(providerId);
  const deviceId = String(meta.deviceId || deviceIdFor(refreshTokenValue));
  let data;
  try {
    data = await requestJson(`${base}${PATHS.refresh}`, {
      method: "POST",
      body: {
        source_id: "autoclaw",
        device_id: deviceId,
        refresh_token: refreshTokenValue,
      },
    });
  } catch (err) {
    // 400002 = refresh 接口不认这枚令牌（老版本账号）：降级走 agent-refresh
    if (Number(err?.upstreamCode) === 400002) {
      data = await requestJson(`${base}${PATHS.agentRefresh}`, {
        method: "POST",
        body: {
          source_id: "autoclaw",
          device_id: deviceId,
          refresh_token: refreshTokenValue,
        },
      });
    } else {
      throw err;
    }
  }
  const accessToken = data?.access_token || data?.accessToken || data?.token;
  if (!accessToken) return null;
  return {
    accessToken: String(accessToken),
    // 服务端会轮换 refresh_token：有新值就用新值
    refreshToken: data?.refresh_token ? String(data.refresh_token) : refreshTokenValue,
    // 真实寿命取自新 token 的 exp；不透明串仍按 28 天兜底（见函数注释）
    expiresIn: autoclawTokenLifetimeSeconds(accessToken, { fallbackSeconds: 28 * 24 * 3600 }),
  };
}

export async function autoclawBalance(providerId, token, meta = {}) {
  const base = baseFor(providerId);
  let total = NaN;
  try {
    const data = await requestJson(`${base}${PATHS.wallets}`, { token });
    total = Number(data?.total_balance ?? data?.totalBalance);
    if (!Number.isFinite(total)) {
      const wallets = Array.isArray(data?.wallets) ? data.wallets : [];
      total = wallets.reduce((acc, wallet) => acc + (Number(wallet?.balance) || 0), 0);
    }
  } catch (err) {
    // v2 钱包不可用时降级 v1（部分账号只开了旧接口）
    try {
      const data = await requestJson(`${base}/agent-assetmgr/api/v1/wallet-instances?wallet_type=all&wallet_scope=all`, { token });
      const list = Array.isArray(data?.items) ? data.items : Array.isArray(data?.wallets) ? data.wallets : [];
      total = list.reduce((acc, w) => acc + (Number(w?.balance) || 0), 0);
    } catch {
      throw err;
    }
  }
  if (!Number.isFinite(total)) total = 0;
  return {
    plan: "AutoClaw",
    credits: total,
    // balance 显式标注「这是余额读数」：积分用完后上游照常返回
    // total_balance=0，那是有效结果（不是「渠道不支持查余额」）。
    // 缺这个字段时 quota-service 会把 0 当成「无数据」，页面误报
    // 「上游未提供余额接口」——用户报的正是用完积分后的这个现象。
    quotas: { 积分: { used: 0, total, balance: total, resetAt: null } },
  };
}

/**
 * 签到。
 *
 * 判据不能只看 HTTP 状态码，也不能只看 `already_completed`：
 * 上游可能回 `success:false, reward_points:0, already_completed:false`（当天没领到
 * 但接口没报错），旧实现会把它误报成「签到成功」。
 * 正确判据：`reward_points > 0` 才算真领到；`already_completed` 才是「今日已领」。
 */
export async function autoclawCheckin(providerId, token) {
  try {
    const base = baseFor(providerId);
    const data = await requestJson(`${base}${PATHS.taskComplete}`, {
      method: "POST",
      token,
      body: { task_id: "daily_signin" },
    });
    const reward = Number(data?.reward_points ?? data?.rewardPoints) || 0;
    if (reward > 0) {
      return { status: "checked-in", message: `签到成功，获得 ${reward} 积分`, points: reward };
    }
    if (data?.already_completed === true) {
      return { status: "already", message: "今日已签到" };
    }
    if (data?.success === true) {
      // success 但没有积分：可能是活动期内不发分（金额为 0），如实报告
      return { status: "checked-in", message: "签到成功（本次未发放积分）" };
    }
    return { status: "failed", message: data?.msg || data?.message || "签到未成功（上游未返回积分）" };
  } catch (err) {
    return { status: "failed", message: err.message || "AutoClaw 签到失败" };
  }
}

/**
 * 触发「登录活跃」——这是活动福利真正发积分的地方。
 *
 * 实测结论（上游实测 2026-10-15 逐条验证）：Weekly Perks / 登录奖励这类活动
 * **没有领取接口**，服务端把「登录」的判据挂在 `POST /userapi/v1/user-info`
 * （客户端启动的固定动作）上，调用即自动入账。签到本身、refresh 的 force 刷新、
 * home-fetch 都**不**触发发放。
 *
 * 幂等：重复调用不会重复入账。失败不影响签到结论（活动福利是附加信息）。
 */
export async function autoclawTriggerLoginActive(providerId, token, meta = {}) {
  try {
    const deviceId = String(meta.deviceId || deviceIdFor(token));
    await requestJson(`${baseFor(providerId)}${PATHS.userInfo}`, {
      method: "POST",
      token,
      body: { source_id: "autoclaw", device_id: deviceId },
    });
    return true;
  } catch {
    return false;
  }
}

/** event_type 前缀（主判据）。 */
const PROMOTION_EVENT_TYPES = ["autoclaw_user_active", "autoclaw_user_signup_day"];
/** activity_id 前缀（event_type 缺失时的兜底）。 */
const PROMOTION_ACTIVITY_PREFIXES = [
  "autoclaw_user_active_reward",
  "autoclaw_user_active_bonus",
  "autoclaw_new_user_day_1_to_7_bonus",
];

/**
 * 读积分流水，确认今天的活动福利是否到账。
 *
 * 判据以 `metadata.event_type` 为主——同一活动期内「一次性大礼包」与「日福利」
 * 两笔的 activity_id 前缀不同，只按单一前缀匹配会漏掉大礼包那笔。
 *
 * 注意 `flow_direction` 的合法值只有 `income`（实测 `credit` / `in` 都是 400001）。
 */
export async function autoclawPromotionReward(providerId, token) {
  try {
    const data = await requestJson(`${baseFor(providerId)}${PATHS.ledgers}`, { token });
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(data?.records) ? data.records : [];
    if (!items.length) return null;
    const today = beijingDateKey(new Date());
    const entries = [];
    for (const item of items) {
      const eventType = String(item?.metadata?.event_type || item?.event_type || "");
      const activityId = String(item?.activity_id || "");
      const matches = PROMOTION_EVENT_TYPES.some((p) => eventType.startsWith(p))
        || PROMOTION_ACTIVITY_PREFIXES.some((p) => activityId.startsWith(p));
      if (!matches) continue;
      const grantDate = String(item?.metadata?.grant_date || item?.grant_date || "");
      if (grantDate && grantDate !== today) continue;
      entries.push({
        amount: Number(item?.amount ?? item?.change_amount) || 0,
        description: String(item?.description || item?.title || "").slice(0, 80),
        activityId,
      });
    }
    if (!entries.length) return null;
    return {
      granted: true,
      points: entries.reduce((sum, e) => sum + e.amount, 0),
      entries,
    };
  } catch {
    // 查询失败不影响签到结论（网络抖动 / 活动结束）
    return null;
  }
}

/** 北京时区的日期键（上游 grant_date 按北京日期）。 */
function beijingDateKey(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function parseAutoclawModels(json, providerId) {
  const root = json?.data && typeof json.data === "object" ? json.data : json;
  const list = Array.isArray(root)
    ? root
    : Array.isArray(root?.models)
      ? root.models
      : Array.isArray(root?.data)
        ? root.data
        : Array.isArray(root?.model_list)
          ? root.model_list
          : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let id = String(item?.id || item?.model || item?.name || item?.config_name || "").trim();
    if (!id) continue;
    if (providerId === "autoclaw-global" && id.startsWith("global/")) id = id.slice(7);
    if (providerId === "autoclaw-cn" && id.startsWith("cn/")) id = id.slice(3);
    if (seen.has(id)) continue;
    seen.add(id);
    const name = String(item?.name || item?.display_name || item?.label || id).slice(0, 64);
    out.push({ id, name });
  }
  return out;
}

export async function autoclawModels(providerId, token) {
  try {
    const data = await requestJson(`${baseFor(providerId)}${PATHS.models}`, { token });
    const models = parseAutoclawModels(data, providerId);
    if (models.length > 0) return models;
  } catch {
    // 部分账号没有开启 OpenAI 兼容代理；继续尝试模型配置接口。
  }
  const data = await requestJson(`${baseFor(providerId)}${PATHS.modelConfig}`, { token });
  const models = parseAutoclawModels(data, providerId);
  if (models.length === 0) throw new Error("AutoClaw 模型目录为空");
  return models;
}

export async function callAutoclawChat({ providerId, token, bodyBuffer, modelId }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  // 双模型标识：头里是完整路由 ID（选计费通道），body 里必须剥掉前缀。
  // 两处发同一个值会选错通道（带前缀的 id 直塞 body）。
  const route = resolveAutoclawRoute(modelId || body.model);
  body.model = route.bodyModelId;
  body.stream = true;
  delete body.user;
  normalizeMaxTokens(body);
  normalizeAutoclawPrompt(body);

  const res = await directFetch(`${baseFor(providerId)}${PATHS.chat}`, {
    method: "POST",
    headers: chatHeaders(token, route.routeModelId),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  // 诊断（临时）：上游非 2xx 时把完整出站 body 落盘——request-log 不记抛错路径，
  // 406 闸门的真实触发内容只能在这里抓。定位后删除此块。
  // 2026-10-30 线上事故：无限追加涨到 317MB（磁盘 93%）。加 20MB 轮转上限：
  // 超过就整体改名 .1（只保留一代），定位信息不丢、磁盘不再被打满。
  if (!res.ok) {
    try {
      const { appendFile, stat: statFile, rename } = await import("node:fs/promises");
      const logFile = "/root/.codebuddy-gateway/autoclaw-non2xx.jsonl";
      const st = await statFile(logFile).catch(() => null);
      if (st && st.size > 20 * 1024 * 1024) {
        await rename(logFile, `${logFile}.1`).catch(() => {});
      }
      await appendFile(
        logFile,
        `${JSON.stringify({ ts: new Date().toISOString(), providerId, model: route.routeModelId, status: res.status, body })}\n`
      );
    } catch {}
  }
  // 406 也可能是 max_tokens 之外的原因（如提示词被闸门拦），文案要指向真实原因
  if (res.status === 404 || res.status === 405) {
    throw new Error(`AutoClaw 上游未开放 HTTP 代理（HTTP ${res.status}）`);
  }
  if (res.status === 406) {
    throw new Error("AutoClaw 上游拒绝了本次请求（HTTP 406）：通常是提示词未通过上游闸门");
  }
  if (res.status === 403) {
    throw new Error("AutoClaw 上游风控拒绝（HTTP 403）：账号可能被绑定了其它平台标识");
  }
  return res;
}

// ── 国际版 OAuth（Zai / Google）──────────────────────────────────────────
//
// 上游约束（逆向自 app.asar，2026-09-22 实测）。
//
// ── 为什么只有国际版走这条 ──────────────────────────────────
// 两个地区的官方登录方式**不一样**：
//   国内版：手机验证码（唯一官方方式），`oauth-captcha-config` 返回 enabled:false
//   国际版：Zai / Google OAuth（唯一登录方式），手机表单在海外构建里被死代码消除
// 上游实测 对此写得很明确：「国际版用户里大量是用 Google/邮箱注册、没绑手机号的人，
// 对这些人手机验证码入口点下去只会稳定失败」。
//
// ── 三步协议 ────────────────────────────────────────────────
//   ① POST {intl}/userapi/overseasv1/oauth-captcha-config  {}
//        → {enabled, region, prefix, scene_id}
//   ② POST {intl}/userapi/overseasv1/{zai|google}-oauth-url
//        {source_id, device_id, navigate_uri, ali_captcha_verify_param}
//        → oauth_url
//   ③ 浏览器登录 → 302 到 navigate_uri?code=&state=
//      POST {intl}/userapi/overseasv1/{zai|google}-oauth-login
//        {source_id, device_id, code, state, navigate_uri} → token 对
//
// ── 两个实锤约束（别尝试绕）──────────────────────────────────
//   · 第②步**强制**阿里云验证码：不带参数回 `631002 当前版本已停止服务`
//     （误导性错误码，换任何 X-Version 都一样），带假值回 `630014 审核失败`。
//     校验顺序是「先验证码、后 navigate_uri」——传非法 navigate_uri 仍只回 630014。
//     实测该场景**不支持无痕模式**（startTracelessVerification 不回任何回调），
//     必须真人过弹窗/滑块。
//   · navigate_uri 只有官方客户端登记的四个端口能过 Zai 的 redirect 校验；
//     别的一律 `Redirect URI not registered for this client`。
//     Google 的名单宽松（端口任意），**别把 Google 的表现当成共同规则**。
//
// ── 我们的做法 ──────────────────────────────────────────────
// 验证码交给用户在自己的浏览器里过（本来就只有真人能过），网关只做服务端的
// ②③ 两跳。这样零浏览器进程，也不需要破解验证码算法。

/** 官方客户端登记的四个回调端口（Zai 的 redirect_uri 白名单）。 */
export const AUTOCLAW_CALLBACK_PORTS = [18432, 19654, 19723, 53699];

const OVERSEAS = "/userapi/overseasv1";
const VENDOR_PATHS = {
  zai: { url: `${OVERSEAS}/zai-oauth-url`, login: `${OVERSEAS}/zai-oauth-login` },
  google: { url: `${OVERSEAS}/google-oauth-url`, login: `${OVERSEAS}/google-oauth-login` },
};

/** 国际版 OAuth 待完成登录：flowId → 上下文。只在内存。 */
const oauthPending = new Map();
const OAUTH_TTL_MS = 10 * 60_000;

function sweepOauth() {
  const now = Date.now();
  for (const [key, item] of oauthPending) {
    if (now - item.createdAt > OAUTH_TTL_MS) oauthPending.delete(key);
  }
}

/**
 * 读 OAuth 开关与验证码场景参数。
 * `enabled:false` 就是「这个构建不走 OAuth」（国内版返回 false）。
 */
export async function autoclawOauthConfig(providerId = "autoclaw-global") {
  const base = BASES[providerId];
  if (!base) throw new Error(`未知的 AutoClaw 渠道：${providerId}`);
  const data = await requestJson(`${base}${OVERSEAS}/oauth-captcha-config`, {
    method: "POST",
    body: {},
  });
  return {
    enabled: Boolean(data?.enabled),
    region: String(data?.region || ""),
    prefix: String(data?.prefix || ""),
    sceneId: String(data?.scene_id || ""),
  };
}

/**
 * 发起国际版 OAuth：返回授权页地址。
 *
 * `captchaParam` 是用户在浏览器里过完阿里云验证码后拿到的
 * `ali_captcha_verify_param`；没有它上游直接拒。
 */
export async function startAutoclawOauth(providerId, vendor, captchaParam, { deviceId = "" } = {}) {
  const base = BASES[providerId];
  if (!base) throw new Error(`未知的 AutoClaw 渠道：${providerId}`);
  const vendorKey = String(vendor || "").toLowerCase();
  const paths = VENDOR_PATHS[vendorKey];
  if (!paths) throw new Error("vendor 只能是 zai 或 google");
  const param = String(captchaParam || "").trim();
  if (!param) {
    throw new Error("缺少阿里云验证码参数（ali_captcha_verify_param），请先在浏览器里完成一次验证");
  }

  sweepOauth();
  // ★★ 2026-11-22 修（用户报「抱歉,登录失败,请重新尝试」）：
  //
  //   device_id 的形态必须与官方客户端一致 —— **64 位十六进制**（32 字节随机）。
  //   本文件 newDeviceId() 的注释就写着这条（照抄 login.rs::new_device_id），
  //   但 OAuth 路径这里用的是 deviceIdFor()，它 `slice(0, 32)` 只输出 32 位。
  //
  //   证据：上游返回的回调 state 里带 `dh`（device hash）= 65 字符
  //   （64 位 hex + 前缀），说明它按 64 位 device 算哈希并**与 state 绑定**；
  //   我们提交 32 位 device → 回跳换码时 device 对不上 → code 作废
  //   → 上游回「抱歉,登录失败,请重新尝试」。
  //
  //   为什么之前「原来还可以」：更早的代码路径可能用了正确长度，或上游
  //   当时不校验 device-length 一致性。无论如何，形态必须对齐官方客户端。
  const device = String(deviceId || "").trim() || newDeviceId();
  const port = AUTOCLAW_CALLBACK_PORTS[0];
  const navigateUri = `http://localhost:${port}/auth/callback-${vendorKey}`;

  const data = await requestJson(`${base}${paths.url}`, {
    method: "POST",
    body: {
      source_id: "autoclaw",
      device_id: device,
      navigate_uri: navigateUri,
      ali_captcha_verify_param: param,
    },
  });
  const oauthUrl = String(data?.oauth_url || data?.oauthUrl || "");
  if (!oauthUrl) throw new Error("上游没有返回授权地址");

  // 上游自己也会生成 state；执行时以回跳里带的为准，这里只做本地索引
  const flowId = `ao-${randomBytes(6).toString("hex")}`;
  oauthPending.set(flowId, {
    providerId,
    vendor: vendorKey,
    device,
    navigateUri,
    createdAt: Date.now(),
  });
  return { flowId, authUrl: oauthUrl, navigateUri };
}

/**
 * 从上游 state 里取出 device 哈希（`dh` 字段）。
 *
 * state 形态：`aosi.<base64url(payload)>.<sig>`（2 段 + 前缀，不是标准 JWT）。
 * payload 是 JSON，`dh` = 发起那次登录所用 device 的 sha256。
 *
 * 解不出来就返回空串 —— 调用方据此跳过校验，**不能让解析失败阻断登录**
 *（上游万一改格式，宁可放过也不要误杀）。
 */
function extractDeviceHashFromState(state) {
  try {
    const parts = String(state || "").split(".");
    if (parts.length < 2) return "";
    const payload = JSON.parse(Buffer.from(parts[1], "base64").toString("utf8"));
    return typeof payload?.dh === "string" ? payload.dh : "";
  } catch {
    return "";
  }
}

/**
 * 用粘贴回来的回调链接完成登录。
 * 接受整条 `http://localhost:18432/auth/callback-zai?code=…&state=…`。
 */
export async function completeAutoclawOauth(flowId, callbackUrl) {
  sweepOauth();
  const item = oauthPending.get(String(flowId || ""));
  if (!item) throw new Error("这次登录已取消或已过期（超过 10 分钟），请重新发起");

  const raw = String(callbackUrl || "").trim();
  if (!raw) throw new Error("请粘贴浏览器地址栏里的完整回调链接");
  let params;
  try {
    params = new URL(raw).searchParams;
  } catch {
    throw new Error("无法解析这条链接，请复制完整地址");
  }
  const code = String(params.get("code") || "").trim();
  const state = String(params.get("state") || "").trim();
  if (!code) throw new Error("链接里没有 code。请确认复制的是授权完成后的地址栏内容");

  // ⚠️ 校验失败时**只记日志、不阻断**（2026-11-22 保守化）。
  //
  //   原打算「不匹配就报错」。但 `dh == sha256(device)` 这个假设**没有独立证据**
  //   —— 上游也可能用 sha256(source_id + device) 之类。算法猜错的后果是
  //   **拦下所有正常登录**，把刚修通的功能弄坏，风险与收益不成比例。
  //
  //   所以降级为：不匹配只 warn，请求照发。等拿到一次「已知成功」的
  //   device+state 配对实证，再决定是否改成硬拦截。
  const dh = extractDeviceHashFromState(state);
  if (dh) {
    const actual = createHash("sha256").update(String(item.device)).digest("hex");
    if (actual !== dh) {
      console.log("[autoclaw] device/dh 不匹配（仍继续）",
        { deviceLen: String(item.device).length, dhLen: dh.length });
    }
  }

  const base = BASES[item.providerId];
  const data = await requestJson(`${base}${VENDOR_PATHS[item.vendor].login}`, {
    method: "POST",
    body: {
      source_id: "autoclaw",
      device_id: item.device,
      code,
      state,
      navigate_uri: item.navigateUri,
    },
  });
  oauthPending.delete(String(flowId));

  const accessToken = String(data?.access_token || data?.accessToken || "");
  if (!accessToken) throw new Error("换码响应里没有 access_token");
  return {
    provider: item.providerId,
    accessToken,
    refreshToken: String(data?.refresh_token || data?.refreshToken || "") || null,
    // 真实寿命取自 token 的 exp；不透明串仍按原有 7 天兜底
    expiresIn: autoclawTokenLifetimeSeconds(accessToken, { fallbackSeconds: 7 * 24 * 3600 }),
    label: String(data?.user_name || data?.userName || "AutoClaw"),
    meta: {
      loginVia: `oauth-${item.vendor}`,
      deviceId: item.device,
      userId: String(data?.user_id || data?.userId || ""),
      realm: item.providerId === "autoclaw-global" ? "global" : "cn",
    },
  };
}

export function forgetAutoclawOauth(flowId) {
  oauthPending.delete(String(flowId || ""));
}
