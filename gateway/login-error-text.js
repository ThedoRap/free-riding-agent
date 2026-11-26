import { logWarn } from "./logbuf.js";

/**
 * 登录失败的人话文案（登录修复批 L1 + L7）。
 *
 * ── 为什么单独一个纯函数模块
 *   线上实点：服务器（国内）直连 auth.meta.com / auth.x.ai / oauth2.googleapis.com
 *   全部超时，面板上「登录出网通道」默认「全局中继 / 直连」，用户点完登录只看到
 *   一句 `fetch failed`——不知道是墙的问题，也不知道该去选一条中继。
 *   另一类更糟：Grok 的设备码请求回 403 + Cloudflare 拦截页，toast 直接把
 *   `<!DOCTYPE html>…` 整页塞给用户。
 *
 *   这里把「网络层失败 / 上游 403+HTML / 上游拒绝换码」三类翻译成可行动的一句话，
 *   原始报文只进日志（logWarn），不进 UI。
 *
 * ── 纯函数纪律
 *   本模块不读 store、不发请求、不改状态；调用方传入 host / relayName / status /
 *   body / error，返回一句中文。因此可以逐条写行为测试。
 */

/** URL → host（解析失败时返回原串，便于把「这是个 IP/怪地址」如实显示）。 */
export function hostNameOf(url) {
  try {
    return new URL(String(url || "")).hostname || String(url || "");
  } catch {
    return String(url || "");
  }
}

/** 响应体是否是一整页 HTML（Cloudflare 拦截页 / 网关错误页）。 */
export function looksLikeHtml(text) {
  return /^\s*(?:<!doctype\s+html|<html[\s>]|<\?xml)/i.test(String(text || ""));
}

/**
 * 报文里**含**一整页 HTML（不一定从头开始）。
 *
 * 服务端抛错处通常把状态与响应体拼进同一条 message（
 * `设备码请求失败（HTTP 403）：<!DOCTYPE html>…`），所以判定不能只认
 * 「以 <!DOCTYPE 开头」。这里只做**判定**，回显仍由本模块固定文案负责。
 */
export function containsHtmlPage(text) {
  return /<!doctype\s+html|<html[\s>]/i.test(String(text || ""));
}

/**
 * 是否网络层失败（连接都没建立起来）。
 *
 * ── 判据以 errno / code 为主（2026-11-26 审查 P2-6）
 *   原先正则里有 `network|timeout|超时|aborted` 这几个**关键词**，于是上游
 *   一条 400 报文里只要恰好写了 `timeout`（很常见：「request timeout」），就会被
 *   判成网络层失败，给用户「直连连不到 host」这种完全错的修法。
 *
 *   现在：先看 `error.code` / `error.cause.code` / `error.name` 这些**结构化**字段
 *   （ECONNREFUSED / ETIMEDOUT / EHOSTUNREACH / ENETUNREACH / ECONNRESET /
 *   ENOTFOUND / EPIPE / UND_ERR_* / ABORT_ERR / TypeError("fetch failed")）；
 *   只有在**没有 HTTP 状态码**时（说明连接没到上游、不可能有状态）才用关键词兜底。
 *
 * @param {unknown} error
 * @param {{status?:number|null}} [opts] 已知的上游 HTTP 状态（有状态即非网络层失败）
 */
export function isNetworkFailure(error, { status = null } = {}) {
  // ① 结构化判据：不看用户可见文案
  const codes = [
    error?.code,
    error?.cause?.code,
    error?.cause?.errno,
    error?.errno,
    error?.name,
  ].filter((v) => v != null).map((v) => String(v).toUpperCase());
  const STRUCTURED = [
    "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET",
    "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ABORT_ERR", "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET", "UND_ERR_CLOSED", "OFFLINE_GUARD_BLOCKED",
  ];
  if (codes.some((c) => STRUCTURED.some((needle) => c.includes(needle)))) return true;
  // AbortSignal.timeout / 手动 abort：DOMException 的 name 就是 AbortError / TimeoutError
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return true;
  // undici 把传输层失败统一包成 TypeError("fetch failed")，cause 里才是真因
  const message = String(error?.message || error || "");
  if (error?.name === "TypeError" && /fetch failed/i.test(message)) return true;
  if (/fetch failed/i.test(message)) return true;
  // ② 有 HTTP 状态 = 上游明确答复过，不可能是「连接没建立」
  if (typeof status === "number") return false;
  // ③ 无状态时才用关键词兜底。`status` 为空意味着上游**从未答复**，
  //    此时 message 里的 timeout / aborted 确实是传输层；`network` 这种
  //    更含糊的词仍然不放（它会和「network policy denied」这类业务拒绝撞车）。
  return /TLS|handshake|socket hang up|other side closed|aborted|timeout|超时/i.test(message);
}

/**
 * 日志用脱敏（审查 P0-1；复审补漏两处）。
 *
 * ── 为什么必须做
 *   原始错误里常常是整页 HTML 拦截页，或者把回调 URL（含 `code=` / `state=`）
 *   整条拼进了 message。直接 logWarn 会把一次性授权码写进日志缓冲，
 *   而日志在面板上可读、也会被导出报障。
 *
 * ── 规则（顺序有讲究，注释在函数体内逐条写）
 *   ① 整页 HTML → 只留 `HTML 拦截页`，有 `<title>` 就把标题带上；
 *   ② `Bearer <值>` / `Basic <值>` → 值整体抹掉（不管长度、是不是三段 JWT）；
 *   ③ JWT 形态的裸串（`a.b.c`，base64url 段）→ 整串抹掉；
 *   ④ 任何 URL 的查询串一律抹掉（`?<query-elided>`）；
 *   ⑤ **敏感键**：`=` 与 JSON 冒号两种写法都认（`key=value` / `"key":"value"`），
 *      值整体换成 `<elided>`，**不限长度**；值以 `{` / `[` 开头时不吞整个结构，
 *      只替换到下一个分隔符前（保持日志可读）；
 *   ⑥ 其它超长 token 字面量（≥32 位）兜底；
 *   ⑦ 最后才截断 —— 截断边界不会切出半个敏感值。
 *
 * ── 复审为什么必须补 ⑤ 的冒号形态
 *   上一版只认 `key=value`，于是 `{"access_token":"abcdefghij"}` 这种短值完全不抹
 *   （裸字面量规则又只认 ≥32 位）。同理 `Bearer` 的 JWT 中间段只有 27 字符时
 *   会残留。两条都是实测泄漏，现在按「键名 + 任意长度值」处理。
 *
 * @param {unknown} raw
 * @param {{maxLen?:number}} [opts]
 * @returns {string}
 */

/**
 * 敏感键名（大小写不敏感）。长的排在前面：`sessionid_ss` 必须先于 `sessionid`
 * 被尝试，否则后者会先吃掉前缀、把 `_ss` 留在原地。
 */
const SENSITIVE_KEYS = [
  "client_secret", "refresh_token", "access_token", "sessionid_ss", "Set-Cookie",
  "authorization", "id_token", "sgcookie", "sessionid", "PTOKEN", "STOKEN",
  "password", "passwd", "ticket", "secret", "cookie", "token", "state", "code", "BDUSS",
].sort((a, b) => b.length - a.length);

const KEY_ALT = SENSITIVE_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

/**
 * 键值对（`=` 或 JSON 冒号）+ 值。
 *
 * 值的四个形态按顺序尝试：
 *   1. 双引号字符串 `"…"`（JSON 最常见）
 *   2. 单引号字符串 `'…'`
 *   3. `{` 开头的对象片段：只吃到下一个分隔符（空白 / `,` / `;` / `&` / `}`），
 *      不吞整个结构
 *   4. `[` 开头的数组片段：同上
 *   5. 裸值：吃到下一个分隔符为止
 */
const KEY_VALUE_RE = new RegExp(
  `(?<!\\w)(['"]?(?:${KEY_ALT})['"]?\\s*[=:]\\s*)`
  // `(?!Bearer|Basic)` 让 `Authorization: Bearer <已抹掉的值>` 交给 Bearer 规则，
  // 不被这里当成「键 = 值」把 `Bearer` 这个词吞掉。
  + `("(?:[^"]*)"|'(?:[^']*)'|\\{(?:[^\\s,;&}]{0,60})|\\[(?:[^\\s,;&\\]]{0,60})|(?!Bearer\\b|Basic\\b)[^\\s,;&}"']+)`,
  "gi",
);

/** `Bearer <值>` / `Basic <值>`：值整体抹掉（不限制长度）。 */
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=\-]{2,}/gi;

/**
 * JWT 形态的裸串：`a.b.c` 三段 base64url。
 * 前两段要求 ≥5 字符（真实的 header / payload 段都远长于此），
 * 第三段宽松（示例里只有 3 字符）——这样 `1.2.3` 这类版本号不会被误抹。
 */
const JWT_RE = /\b[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{2,}\b/g;

export function sanitizeErrorForLog(raw, { maxLen = 400 } = {}) {
  let text = String(raw ?? "");
  if (!text) return "(空)";
  // ① 整页 HTML：只留标题（连正文都不进日志）
  if (containsHtmlPage(text)) {
    const title = /<title[^>]*>([\s\S]{0,120}?)<\/title>/i.exec(text)?.[1]?.replace(/\s+/g, " ").trim();
    return title ? `HTML 拦截页：${title}` : "HTML 拦截页";
  }
  // ② Bearer / Basic 的值（必须在键值规则之前：否则 `authorization: Bearer xxx`
  //    会先被键值规则吃掉 `Bearer` 这个词，真正的 token 留在原地）
  text = text.replace(BEARER_RE, (_m, scheme) => `${scheme} <elided>`);
  // ③ JWT 裸串（三段 base64url）整串抹掉
  text = text.replace(JWT_RE, "<elided>");
  // ④ URL 查询串整体抹掉（保留 scheme/host/path 便于定位是哪个端点）
  text = text.replace(/\b(https?:\/\/[^\s"'<>）)]+)/gi, (url) => {
    const q = url.indexOf("?");
    return q >= 0 ? `${url.slice(0, q)}?<query-elided>` : url;
  });
  // ⑤ 敏感键：`key=value` 与 `"key":"value"` 两种写法都认，值不限长度
  text = text.replace(KEY_VALUE_RE, (_m, prefix) => `${prefix}<elided>`);
  // ⑥ 兜底：其它超长 token 字面量（≥32 位连续 base64url/十六进制）
  text = text.replace(/\b[A-Za-z0-9_\-]{32,}\b/g, "<elided>");
  // ⑦ 先脱敏后截断
  text = text.replace(/\s+/g, " ").trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

/**
 * 网络层 / 上游拒绝的统一文案（L1 第 3 条）。
 *
 * @param {object} p
 * @param {string} p.host          目标 host（用于告诉用户「连不到哪里」）
 * @param {string} [p.relayName]   本次走的出网通道名；空 = 直连
 * @param {number|null} [p.status] 上游 HTTP 状态（网络层失败时为 null）
 * @param {string} [p.body]        上游响应体（只用于判定 403+HTML，绝不回显）
 * @param {unknown} [p.error]      抛出的错误（判定网络层失败）
 * @returns {string}
 */
export function loginNetworkErrorText({ host = "上游", relayName = "", status = null, body = "", error = null } = {}) {
  const target = String(host || "上游");
  // ① 上游明确用 403 + 拦截页拒绝这个出口（Cloudflare 地区/出口封禁）
  //    body 可能是整页 HTML，也可能只是抛错 message（服务端抛错处把状态与
  //    响应体拼在一起）——两种都认，但输出永远只有下面这一句。
  if (status === 403 && (looksLikeHtml(body) || containsHtmlPage(body))) {
    return "上游拒绝了这个出口的请求（HTTP 403），请换一条出口再试";
  }
  // ② 网络层失败：区分直连与经中继，因为修法不同
  //    判定带上 status：有 HTTP 状态的错误已由上游明确答复，不是「连不上」。
  if (isNetworkFailure(error, { status }) || (status == null && error)) {
    if (relayName) {
      return `经中继「${relayName}」连不到 ${target}，请换一条中继或到『中继』页重新测试`;
    }
    return `直连连不到 ${target}（服务器到该地址不通），请在『登录出网通道』选一条中继后重试`;
  }
  // ③ 其它 HTTP 拒绝：保留状态码（用户报障时需要），但不带响应体
  if (status != null) {
    return `上游返回 HTTP ${status}，请稍后重试或换一条出网通道`;
  }
  return String(error?.message || error || "登录请求失败");
}

/** 从任意文本里摘出上游错误码（STS5.1805 / invalid_grant / error_description）。 */
export function extractUpstreamCode(raw) {
  const text = String(raw || "");
  // 华为云：STS5.1805（invalid authorization code）
  const sts = /\b(STS\d+\.\d+)\b/.exec(text);
  if (sts) return sts[1];
  // OAuth 标准错误码
  const oauth = /\b(invalid_grant|invalid_client|invalid_request|access_denied|expired_token)\b/.exec(text);
  if (oauth) return oauth[1];
  // JSON 体里的 error / error_code（不上屏，只用于拼一句短文案）
  try {
    const json = JSON.parse(text);
    for (const key of ["error_code", "error", "code"]) {
      const value = typeof json?.[key] === "string" ? json[key].trim() : "";
      if (value && value.length <= 40) return value;
    }
  } catch {
    // 不是 JSON：不猜
  }
  return "";
}

/**
 * 换票 / 换码失败的文案（L7）。
 *
 * 规则：凡是「授权码无效 / 已过期 / 一次性码被消费」这一类，统一说成
 * 「授权码无效或已过期，请重新授权（完成）」；上游给了错误码就放在括号里。
 * 绝不把上游 JSON 原样拼进提示。
 *
 * @param {string} providerId 渠道 id（accio / codearts / claude / ...）
 * @param {string} raw        原始错误文案（会被写进日志，不进 UI）
 * @returns {string}
 */
export function loginExchangeErrorText(providerId, raw) {
  const provider = String(providerId || "").toLowerCase();
  const text = String(raw || "");

  // ── Accio：换码响应里没有 accessToken ────────────────────────
  if (provider === "accio" || provider === "accio-cn") {
    if (/缺少 accessToken|missing accessToken|no access[_ ]?token/i.test(text)) {
      return "授权码无效或已过期，请重新打开授权页完成授权";
    }
    const code = extractUpstreamCode(text);
    return code
      ? `授权码无效或已过期（上游 ${code}），请重新打开授权页完成授权`
      : "授权码无效或已过期，请重新打开授权页完成授权";
  }

  // ── CodeArts / OfficeAce：华为云 STS ─────────────────────────
  if (provider === "codearts" || provider === "officeace") {
    const code = extractUpstreamCode(text);
    if (code && /^STS\d+\.\d+$/.test(code)) {
      return `授权码无效或已过期（上游 ${code}），请重新授权`;
    }
    if (/invalid.?grant|authorization code|授权码|expired/i.test(text)) {
      return "授权码无效或已过期，请重新授权";
    }
    if (code) return `授权失败（上游 ${code}），请重新授权`;
    return "授权失败，请重新授权";
  }

  // ── Google OAuth（Antigravity）──────────────────────────────
  if (provider === "antigravity") {
    const code = extractUpstreamCode(text);
    if (code === "invalid_grant" || /invalid.?grant|expired|already been used/i.test(text)) {
      return "授权码无效或已过期（上游 invalid_grant），请重新打开授权页完成授权";
    }
    if (code) return `授权失败（上游 ${code}），请重新打开授权页完成授权`;
    return "授权码无效或已过期，请重新打开授权页完成授权";
  }

  // ── CPA 系（codex / claude / grok / kimicode / muse / devin）──
  if (["codex", "claude", "grok", "kimicode", "muse", "devin"].includes(provider)) {
    const code = extractUpstreamCode(text);
    if (/缺少 access_token|missing access[_ ]?token|响应缺少/i.test(text)) {
      return "授权码无效或已过期，请重新授权";
    }
    if (code === "invalid_grant" || /invalid.?grant|expired|incorrect|already used/i.test(text)) {
      return `授权码无效或已过期（上游 ${code || "invalid_grant"}），请重新授权`;
    }
    if (code) return `授权失败（上游 ${code}），请重新授权`;
    return "授权失败，请重新授权";
  }

  // 其它渠道（不在本批范围）：原样返回，但调用方仍应把原文写日志
  return text;
}

/**
 * 记录原始错误（含上游报文），返回给用户的那句另算。
 * 统一入口，避免各处忘记落日志后无从排查。
 *
 * 落日志前一律过 `sanitizeErrorForLog`：整页 HTML 只留标题、URL 查询串与
 * 授权码 / state / cookie / token 一律抹掉（审查 P0-1）。
 */
export function logAndDescribeExchangeError(providerId, raw, scope = "login", logger = logWarn) {
  const detail = sanitizeErrorForLog(raw, { maxLen: 600 });
  logger(scope, `${providerId} 换票失败（原始报文已脱敏保留）：${detail}`);
  return loginExchangeErrorText(providerId, String(raw ?? ""));
}

/**
 * 把一次「登录失败」的排障要素写成一条日志（审查 P0-1）。
 *
 * 任务书 L1 第 3 条要求「保留原始错误文案到日志里便于排查」：用户只该看到
 * 一句人话，但面板的「系统日志」必须能回答「哪个渠道、走没走中继、连的是谁、
 * errno 是什么、上游回了什么」。
 *
 * @param {object} p
 * @param {string} p.scope        日志来源（"login" / "oauth"）
 * @param {string} p.provider     渠道 id
 * @param {string} [p.stage]      失败阶段（start / complete / poll）
 * @param {string} [p.host]       目标 host
 * @param {string} [p.relayName]  中继名（空 = 直连）
 * @param {unknown} p.error       原始错误
 * @param {number|null} [p.status] 上游 HTTP 状态
 * @param {(source:string,message:string)=>void} [p.logger] 注入 logger（测试用）
 * @returns {string} 实际写进日志的那条 message（便于断言）
 */
export function logLoginFailure({
  scope = "login",
  provider = "",
  stage = "",
  host = "",
  relayName = "",
  error = null,
  status = null,
  logger = logWarn,
} = {}) {
  const errno = error?.code || error?.cause?.code || error?.errno || error?.cause?.errno || "";
  const httpStatus = status ?? null;
  const parts = [
    `渠道=${provider || "?"}`,
    stage ? `阶段=${stage}` : "",
    `出口=${relayName ? `中继「${relayName}」` : "直连"}`,
    `目标=${host || "?"}`,
    errno ? `errno=${errno}` : "",
    httpStatus != null ? `HTTP=${httpStatus}` : "",
    `错误=${sanitizeErrorForLog(error?.message || error, { maxLen: 400 })}`,
  ].filter(Boolean);
  const message = `登录失败：${parts.join(" · ")}`;
  logger(scope, message);
  return message;
}
