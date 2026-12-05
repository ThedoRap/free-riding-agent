import { createHash, randomUUID } from "node:crypto";
import os from "node:os";

/**
 * 渠道注册表（2026-10-27 拆分重构）。
 *
 * 每个渠道的常量独立在 accounts/providers/<渠道名>.js —— 修改/新增一个渠道
 * 只碰一个文件，不再在几百行的大对象里找位置。本文件只做三件事：
 *   ① 汇总各渠道常量为 PROVIDERS 表（key = provider id，与拆分前逐字一致）
 *   ② ZCode 客户端身份头（zcodeIdentityHeaders，多渠道共用）
 *   ③ headersFor / providerMeta / getProvider（对外 API 不变，所有调用方零改动）
 *
 * 新增渠道的步骤：
 *   1. 新建 accounts/providers/<渠道名>.js，导出渠道常量（shape 见现有文件）
 *   2. 在下方 import + PROVIDERS 表登记
 *   3. 若 headersFor 需要专属鉴权头，在 accounts/providers/headers.js 加分支
 *   4. 模型目录在 models/catalog.js（渠道独立表）；专用聊天通道在 gateway/<渠道名>.js
 */

import { codebuddyCn } from "./providers/codebuddy-cn.js";
import { codebuddyIntl } from "./providers/codebuddy-intl.js";
import { zcodeZai } from "./providers/zcode-zai.js";
import { zcodeBigmodel } from "./providers/zcode-bigmodel.js";
import { zcodeStartPlan } from "./providers/zcode-start-plan.js";
import { zcodeOffpeak } from "./providers/zcode-offpeak.js";
import { zcodeHighspeed } from "./providers/zcode-highspeed.js";
import { loomy } from "./providers/loomy.js";
import { minimax } from "./providers/minimax.js";
import { mimoPlan } from "./providers/mimo-plan.js";
import { catpaw } from "./providers/catpaw.js";
import { xiaohuanxiong } from "./providers/xiaohuanxiong.js";
import { trae } from "./providers/trae.js";
import { traeIntl } from "./providers/trae-intl.js";
import { qoderCn } from "./providers/qoder-cn.js";
import { qoderIntl } from "./providers/qoder-intl.js";
import { qwenwork } from "./providers/qwenwork.js";
import { teleagent } from "./providers/teleagent.js";
import { autoclawCn } from "./providers/autoclaw-cn.js";
import { autoclawGlobal } from "./providers/autoclaw-global.js";
import { dumate } from "./providers/dumate.js";
import { doubaoWork } from "./providers/doubao-work.js";
import { kuku } from "./providers/kuku.js";
import { monkeycode } from "./providers/monkeycode.js";
import { monkeycodeIntl } from "./providers/monkeycode-intl.js";
import { commandcode } from "./providers/commandcode.js";
import { clineFree } from "./providers/cline-free.js";
import { clinePass } from "./providers/cline-pass.js";
import { opencodeZen } from "./providers/opencode-zen.js";
import { opencodeGo } from "./providers/opencode-go.js";
// ★ 免密钥渠道（2026-11-22）：无账号、无 Key、无登录。
//   auth:"none" + 空 token → headersFor 的 `!token` 短路只返回 provider.headers，
//   不会发出 `Authorization: Bearer `（上游虽不拒，但发空 Bearer 不干净）。
import { kiloFree } from "./providers/kilo-free.js";
import { opencodeZenFree } from "./providers/opencode-zen-free.js";
import { opendesign } from "./providers/opendesign.js";
import { accio } from "./providers/accio.js";
import { accioCn } from "./providers/accio-cn.js";
import { codearts } from "./providers/codearts.js";
import { antigravity } from "./providers/antigravity.js";
import { officeace } from "./providers/officeace.js";
import { orcaterm } from "./providers/orcaterm.js";
import { codex } from "./providers/codex.js";
import { claude } from "./providers/claude.js";
import { grok } from "./providers/grok.js";
import { kimicode } from "./providers/kimicode.js";
import { kimiwork } from "./providers/kimiwork.js";
import { muse } from "./providers/muse.js";
import { museweb } from "./providers/museweb.js";
import { devin } from "./providers/devin.js";
import { ollama } from "./providers/ollama.js";
// ★ 2026-11-22：LobsterAI（有道龙虾）。账号渠道，走 portal 登录 + authCode 换 token。
import { lobsterai } from "./providers/lobsterai.js";
// ★ 2026-11-24：Capy（capy.ai）。账号渠道，粘贴 Clerk __client cookie；agent 线程协议。
import { capy } from "./providers/capy.js";
// ★ 2026-11-24：Amazon Quick（AWS AIDP）。账号渠道，WS 二进制帧 + EventStream 双层封装。
import { amazonquick } from "./providers/amazonquick.js";
// ★ 2026-12-04：StepCode（阶跃星辰桌面端）。两个变体国内在前；登录是官方 CLI 的
//   浏览器授权 + 轮询（gateway/stepcode.js），模型 key 永不过期且不可刷新。
import { stepcodeCn } from "./providers/stepcode-cn.js";
import { stepcodeIntl } from "./providers/stepcode-intl.js";

export const PROVIDERS = {
  "codebuddy-cn": codebuddyCn,
  "codebuddy-intl": codebuddyIntl,
  "zcode-zai": zcodeZai,
  "zcode-bigmodel": zcodeBigmodel,
  "zcode-start-plan": zcodeStartPlan,
  "zcode-offpeak": zcodeOffpeak,
  "zcode-highspeed": zcodeHighspeed,
  loomy,
  minimax,
  "mimo-plan": mimoPlan,
  catpaw,
  xiaohuanxiong,
  trae,
  "trae-intl": traeIntl,
  "qoder-cn": qoderCn,
  "qoder-intl": qoderIntl,
  qwenwork,
  teleagent,
  "autoclaw-cn": autoclawCn,
  "autoclaw-global": autoclawGlobal,
  dumate,
  "doubao-work": doubaoWork,
  kuku,
  monkeycode,
  "monkeycode-intl": monkeycodeIntl,
  commandcode,
  "cline-free": clineFree,
  "cline-pass": clinePass,
  "opencode-zen": opencodeZen,
  "opencode-go": opencodeGo,
  // 免密钥免费池（无账号、无 Key）
  "kilo-free": kiloFree,
  "opencode-zen-free": opencodeZenFree,
  opendesign,
  accio,
  "accio-cn": accioCn,
  codearts,
  antigravity,
  officeace,
  orcaterm,
  codex,
  claude,
  grok,
  kimicode,
  kimiwork,
  muse,
  museweb,
  devin,
  ollama,
  lobsterai,
  capy,
  amazonquick,
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。声明顺序国内在前。
  "stepcode-cn": stepcodeCn,
  "stepcode-intl": stepcodeIntl,
};

export function getProvider(id) {
  return PROVIDERS[id] || null;
}

/** ZCode 客户端版本（与 User-Agent / X-ZCode-App-Version 同源）。 */
const ZCODE_APP_VERSION = "3.16.2";

/** `process.platform` → ZCode bundle `Nno()` 的 X-Os-Category 取值。 */
function zcodeOsCategory() {
  const p = process.platform;
  if (p === "darwin") return "macos";
  if (p === "win32") return "windows";
  return "linux";
}

/**
 * ZCode 客户端身份头（逐字对齐 zcode-api `buildIdentityHeaders` / bundle `pio`）。
 *
 * 上游按这套头做「是不是官方客户端」的指纹判定，并把它作为缓存分区的一部分：
 * 少了 `X-Device-Mid`（官方注册时生成一次、永久复用的 UUIDv4）时，缓存分区键
 * 不稳定 → 命中率退化。请求/追踪 ID 每次新生成；聊天路径的 x-session-id
 * 则由调用方传入稳定值，避免破坏上游缓存会话亲和。
 *
 * deviceMid 由账号标识派生（sha256 → UUIDv4 形态），保证**同账号跨请求稳定**：
 * 真实客户端的 deviceMid 是持久值，随机生成等于每轮换分区。
 */
export function zcodeIdentityHeaders(meta = null, sessionId = "") {
  const seed = String(meta?.deviceMid || meta?.deviceId || meta?.userId || "");
  const stableSessionId = String(sessionId || "").trim();
  let deviceMid = "";
  if (seed) {
    const h = createHash("sha256").update(`zcode-mid:${seed}`).digest("hex");
    deviceMid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } })();
  const locale = (() => { try { return Intl.DateTimeFormat().resolvedOptions().locale || "en-US"; } catch { return "en-US"; } })();
  return {
    "HTTP-Referer": "https://zcode.z.ai",
    "X-Platform": `${platform}-${arch}`,
    "X-Release-Channel": "production",
    "X-Client-Language": locale,
    "X-Client-Timezone": tz,
    "X-Os-Category": zcodeOsCategory(),
    "X-Os-Version": String(os.release()),
    ...(deviceMid ? { "X-Device-Mid": deviceMid } : {}),
    "x-request-id": randomUUID(),
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": randomUUID(),
    "x-query-id": randomUUID(),
    "x-session-id": stableSessionId || randomUUID(),
  };
}

/** Accio 业务接口的通用头集（gateway/accio.js apiHeaders 的只读复本，
 *  供通用链路兜底；两地区只差 x-package-region 一项）。
 *  逐字对齐参考实现 network.rs::headers()（VERSION / USER_AGENT 见
 *  gateway/accio.js 的 ACCIO_INTL_CLIENT / ACCIO_CN_CLIENT）。 */
function accioApiHeaders(providerId) {
  return {
    Accept: "application/json",
    "Accept-Language": "en",
    "x-language": "en",
    "x-platform": "desktop",
    "x-os": process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
    "x-app-version": "0.34.4",
    "x-package-region": providerId === "accio-cn" ? "CN" : "GLOBAL",
    "User-Agent": "agent2api-accio/3.3.0",
  };
}

/** 按 provider 的 auth 类型构造鉴权头（token 为账号 accessToken/session/API Key）。 */
export function headersFor(provider, token, meta = null, sessionId = "") {
  const headers = { ...(provider?.headers || {}) };
  if (!provider || !token) return headers;
  if (provider.identityHeaders) Object.assign(headers, zcodeIdentityHeaders(meta, sessionId));
  if (provider.auth === "x-api-key") {
    // API Key 导入用 x-api-key；OAuth 登录得到的 bearer token 用 Authorization。
    if (meta?.authStyle === "bearer") headers.Authorization = `Bearer ${token}`;
    else headers["x-api-key"] = token;
  } else if (provider.auth === "loomy") {
    headers.Authorization = `Bearer ${token}`;
    headers.token = token;
    headers.traceparent = `00-${randomUUID().replace(/-/g, "")}-${randomUUID().replace(/-/g, "").slice(0, 16)}-01`;
  } else if (provider.auth === "catpaw") {
    headers["X-Auth-Token"] = token;
    headers["X-Passport-Token"] = token;
  } else if (provider.auth === "cookie") {
    headers.Cookie = String(token);
  } else if (provider.auth === "cline") {
    headers.Authorization = `Bearer ${token}`;
    headers["X-CLIENT-TYPE"] = "cline-sdk";
    headers["X-CLIENT-VERSION"] = "3.0.62";
    headers["X-PLATFORM"] = "terminal";
    headers["X-PLATFORM-VERSION"] = "3.0.62";
    headers["X-CORE-VERSION"] = "0.0.70";
    headers["HTTP-Referer"] = "https://cline.bot";
    headers["X-Title"] = "Cline";
    headers["X-IS-MULTIROOT"] = "false";
    headers["User-Agent"] = "Cline/3.0.62";
  } else if (provider.auth === "autoclaw") {
    // AutoClaw 需要同时带 Authorization 与 X-Authorization；实际聊天由
    // callAutoclawChat 生成带签名的完整头，这里用于通用读取/兜底。
    headers.Authorization = `Bearer ${token}`;
    headers["X-Authorization"] = `Bearer ${token}`;
    headers["X-Client-Type"] = "pc";
    headers["X-Product"] = "autoclaw";
    headers["X-Version"] = "1.18.5";
    headers["X-Tm"] = "mac";
    headers["User-Agent"] = "AutoClaw/1.18.5";
  } else if (provider.auth === "kuku") {
    // token 存整段 Cookie 头（BDUSS=…; STOKEN=…; …）；normalizeCookie 在
    // gateway/kuku.js 里补恒附加的 gfprotpl=genflowpro 并剥统计 Cookie。
    headers.Cookie = String(token);
  } else if (provider.auth === "monkeycode") {
    // token 存 session cookie 裸值（monkeycode_ai_session）；头集在
    // callMonkeycodeChat 里按站点伪装（Origin/Referer + monkeycode-local-proxy）。
    headers.Cookie = `monkeycode_ai_session=${token}`;
  } else if (provider.auth === "commandcode") {
    // 官方 CLI 伪装头是协议的一部分（User-Agent: cli 不是默认值；
    // x-command-code-version 报已实现的协议版本而不是 npm 最新版；
    // 不发 x-co-flag——不在 CLI 常量表里，发出去是破绽）。
    headers["User-Agent"] = "cli";
    headers["x-command-code-version"] = "1.53.1";
    headers["x-cli-environment"] = "production";
    headers.Authorization = `Bearer ${token}`;
  } else if (provider.auth === "accio") {
    // Accio **刻意不带 Authorization**（桌面端一个请求都不带它，鉴权全靠
    // body/query 里的 accessToken，多一个头徒增风控面）。实际聊天由
    // callAccioChat 构造完整头，这里只给业务接口用的通用头集。
    Object.assign(headers, accioApiHeaders(provider.id));
  } else if (provider.auth === "codearts") {
    // CodeArts 的鉴权是每个请求现算的 SDK-HMAC-SHA256 签名（Authorization 在
    // 签名完成前不存在）；实际聊天/查询由 callCodeartsChat / codeartsBalance
    // 生成带签名的完整头，这里没有任何可预置的凭据头。
  } else if (provider.auth === "opencode") {
    // OpenCode Go 按 session 头限流：同一 token 固定一个会话，避免每次请求
    // 都被当成新用户。
    const session = `ses_${createHash("sha256").update(String(token)).digest("hex").slice(0, 32)}`;
    headers.Authorization = `Bearer ${token}`;
    headers["x-opencode-session"] = session;
    headers["x-opencode-session-id"] = session;
  } else if (provider.auth === "claude") {
    // Claude Code OAuth：只能用 Authorization Bearer，绝不能带 x-api-key
    // （OAuth 凭据 + x-api-key 上游直接 401）。beta 串按官方 claude-cli 形状。
    headers.Authorization = `Bearer ${token}`;
    headers["anthropic-beta"] = "claude-code-20250219,oauth-2025-04-20";
    headers["User-Agent"] = "claude-cli/2.1.280 (external, cli)";
    headers["X-App"] = "cli";
  } else if (provider.auth === "kimicode") {
    // KimiCode：聊天走 Anthropic Messages，上游只认 Bearer（桌面 rxe/aSe/nf
    // 三个查询端点同样只发 Authorization + Accept，不带 X-Msh 家族）。
    headers.Authorization = `Bearer ${token}`;
  } else if (provider.auth === "kimiwork") {
    // KimiWork 管理面（auth.kimi.com / www.kimi.com 的 Connect RPC）头集：
    // 实际聊天由 callKimiworkChat 用 meta.modelApiKey 单独构造。
    headers.Authorization = `Bearer ${token}`;
    headers["x-msh-device-id"] = String(meta?.deviceId || "");
    headers["x-msh-platform"] = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "web";
    headers["x-msh-version"] = "3.2.20.18";
  } else {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * provider 的 family/channel 元数据（给聚合模型与 UI 使用）。
 *
 * ★ 2026-11-22：新增 keyless / privacyNotice / quotaNotice 三个字段。
 *
 * 起因是独立审查抓到的「写了但没接」：免密钥渠道的隐私提示与额度语义
 * 原本只写在渠道常量的注释和字段里，而 providerMeta 是这条链路**唯一**的
 * 元数据出口 —— 不加进来，前端永远读不到，那就是死字段。
 *
 * 设计约束：这三个字段**只在有值时出现**（不写 undefined/null），
 * 前端据此判断「有没有提示要显示」，避免所有渠道都渲染一个空的提示位。
 */
export function providerMeta(id) {
  const provider = getProvider(id);
  if (!provider) return null;
  return {
    id: provider.id,
    label: provider.label,
    family: provider.family,
    channel: provider.channel,
    ...(provider.keyless === true ? { keyless: true } : {}),
    ...(typeof provider.privacyNotice === "string" && provider.privacyNotice
      ? { privacyNotice: provider.privacyNotice }
      : {}),
    ...(typeof provider.quotaNotice === "string" && provider.quotaNotice
      ? { quotaNotice: provider.quotaNotice }
      : {}),
  };
}

export { ZCODE_APP_VERSION };
