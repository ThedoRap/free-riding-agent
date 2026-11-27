/**
 * 天翼登录同源代理：把 open.e.189.cn 的页面与接口透传到网关域下，
 * 让用户在**同源页面**里完成滑块，从而让滑块结果落在网关的会话上。
 *
 * ── 为什么必须同源 ──────────────────────────────────────────
 * 实测：滑块结果按「会话（lt/reqid + cookie）」绑定，
 * 同一手机号换一个会话仍然要滑块。所以 iframe 跨域（浏览器里是另一个
 * 会话）拖完滑块，网关这边照样 20101。
 *
 * 把页面代理到 /api/accounts/teleagent/189/proxy/ 之后：
 *   · 页面里的相对请求都打到网关 → 同一个 cookie 罐
 *   · 用户在弹窗里拖滑块 → 网关的会话被标记通过
 *   · 前端再点「发送验证码」→ 网关直接就能发出去
 */
import { directFetch } from "../net/direct-fetch.js";

const UPSTREAM = "https://open.e.189.cn";
/**
 * 静态资源在**另一个域名**下（static.e.189.cn），不能统统发给 open.e.189.cn。
 * 189 的页面把 script/css/image 都写成绝对地址指向 static，如果我们也
 * 用 open 的域名去取，会拿到 404 —— 表现就是 iframe 里「网络开小差了」。
 */
const UPSTREAM_STATIC = "https://static.e.189.cn";
const PROXY_PREFIX = "/api/accounts/teleagent/189/proxy";
/**
 * 代理资源的构建戳。
 *
 * 代理返回的 JS/HTML 是被**动态改写**过的（domain 换成代理前缀、
 * 绝对地址换相对地址）。浏览器按 URL 缓存，用户若在改版前访问过，
 * 会一直用改写前的 App.js → 直连 open.e.189.cn → CORS 报错。
 * 给 HTML 里的 js/css 引用追加 `?_v=<戳>`，URL 一变就强制重新拉。
 *
 * 改改写逻辑时**同步改这里**，等于给所有客户端做一次缓存击穿。
 */
const PROXY_BUILD = "20261102-2";

/** 哪些上游路径允许代理（白名单，避免变成开放代理）。 */
const ALLOWED_PREFIXES = [
  "/api/logbox/",
  "/api/account/",
  "/static/",
  "/open/",
];

/** 逐跳头，不能透传。 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

const MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024;

/** 校验代理路径不含穿越/特殊跳转字符，且解析后仍落在目标 origin 内。 */
export function isSafeTeleagentProxyPath(upstreamPath, upstreamOrigin) {
  const p = String(upstreamPath || "");
  if (!ALLOWED_PREFIXES.some((prefix) => p.startsWith(prefix))) return false;
  if (p.includes("..") || p.includes("\\") || p.includes("@") || /%2e/i.test(p) || /[\u0000-\u001f\u007f]/.test(p)) {
    return false;
  }
  try {
    const resolved = new URL(p, upstreamOrigin);
    return resolved.origin === upstreamOrigin && ALLOWED_PREFIXES.some((prefix) => resolved.pathname.startsWith(prefix));
  } catch {
    return false;
  }
}

/**
 * 处理一次代理请求。
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {string} pathname  形如 /api/accounts/teleagent/189/proxy/api/logbox/xxx
 * @param {string} search    原始 query（含 ?）
 */
export async function proxyTeleagentLogin(req, res, pathname, search = "") {
  const upstreamPath = pathname.slice(PROXY_PREFIX.length) || "/";

  // 静态资源走 static.e.189.cn，其余走 open.e.189.cn
  const upstreamOrigin =
    upstreamPath.startsWith("/open/login/page/web/") ? UPSTREAM_STATIC : UPSTREAM;

  // 白名单 + 路径穿越/SSRF 校验：只代理登录相关的安全路径
  if (!isSafeTeleagentProxyPath(upstreamPath, upstreamOrigin)) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "forbidden", message: "该路径不允许代理" } }));
    return;
  }

  // 收集请求体（POST 用），限制大小防 OOM
  const chunks = [];
  let bodySize = 0;
  for await (const chunk of req) {
    bodySize += chunk.length;
    if (bodySize > MAX_PROXY_BODY_BYTES) {
      res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: { code: "payload_too_large", message: "代理请求体超过大小限制" } }));
      return;
    }
    chunks.push(chunk);
  }
  const body = chunks.length ? Buffer.concat(chunks) : null;
  const target = `${upstreamOrigin}${upstreamPath}${search}`;

  // 只转发业务头；Cookie 必须带（会话靠它）
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (key === "host") continue;
    if (key === "origin" || key === "referer") continue; // 由我们重设
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  headers.host = new URL(upstreamOrigin).host;
  headers.origin = upstreamOrigin;
  headers.referer = `${UPSTREAM}/`;
  // 上游挂在 CDN 后面（响应里能看到 ctl-cache-status: HIT）。
  // 我们要的是**当前**内容再改写，所以强制回源，不吃 CDN 缓存。
  headers["cache-control"] = "no-cache";
  headers["pragma"] = "no-cache";

  let upstreamRes;
  try {
    upstreamRes = await directFetch(target, {
      method: req.method,
      headers,
      ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    });
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "upstream_failed", message: String(err?.message || err) } }));
    return;
  }

  const outText = await upstreamRes.text();

  // ── HTML 改写：把 static.e.189.cn 的绝对地址换成代理路径 ──────
  // 189 的页面把 script/css/image 都写成 `https://static.e.189.cn/...`。
  // 如果原样返回，浏览器会直接去 static 域名取 —— 脚本就不在同源下了，
  // 它内部按 `document.domain` 拼出来的接口地址也就绕过了代理。
  // 统一改写成 /api/accounts/teleagent/189/proxy/open/login/... 之后，
  // 脚本与页面同源，接口自然回代理。
  //
  // 另外给每个资源加 `_v=<构建戳>`：代理返回的 JS 是被**动态改写**过的
  // （domain 换成代理前缀）。浏览器按 URL 缓存，用户此前加载过改写前的
  // 旧 App.js 就会一直直连 open.e.189.cn（CORS 报错）。
  // 加版本戳后 URL 变了，浏览器必须重新拉。
  const buildStamp = PROXY_BUILD;
  let resBody = outText;
  const isHtml = /^text\/html/i.test(upstreamRes.headers.get("content-type") || "");
  if (isHtml) {
    resBody = resBody
      .replace(/https:\/\/static\.e\.189\.cn\//gi, `${PROXY_PREFIX}/`)
      .replace(/https:\/\/open\.e\.189\.cn\//gi, `${PROXY_PREFIX}/`)
      // 协议相对写法 //static.e.189.cn/...
      .replace(/\/\/static\.e\.189\.cn\//gi, `${PROXY_PREFIX}/`);
    // 给 .js / .css 引用追加版本戳（已有 query 的用 &）
    resBody = resBody.replace(
      /(\/api\/accounts\/teleagent\/189\/proxy\/[^"'\s>]+\.(?:js|css))(?:\?([^"'\s>]*))?/gi,
      (m, path, q) => `${path}?_v=${buildStamp}${q ? `&${q}` : ""}`
    );
  }

  // ── 改写 App.js 里的 domain ────────────────────────────────
  // 189 的前端有**两处** domain，作用不同（实测）：
  //   ① 模块 0 的全局 config（真正拼接口地址用的就是它）：
  //        var n={initData:{},domain:"https://open.e.189.cn",isRefresh:!1};window.config2=n
  //      页面里所有请求都是 `d["a"].domain + "/api/logbox/oauth2/xxx.do"`，
  //      其中 d = a(0) —— 也就是说**必须改这一处**，否则接口仍直连上游
  //      （浏览器会报 CORS：Access to XMLHttpRequest at 'https://open.e.189.cn/…'）。
  //   ② RSA_Pwd 模块的 domain：
  //        domain:"localhost"==document.domain?"https://open.e.189.cn":"//"+document.domain
  //      只用于该模块内部，原先只改这里，所以改了也没用。
  //
  // 两处都改成代理前缀，任何一处生效都能回到代理。
  if (/\.js(\?|$)/i.test(upstreamPath) && resBody.includes("open.e.189.cn")) {
    // ② 条件表达式版本
    resBody = resBody.replace(
      /"localhost"\s*==\s*document\.domain\s*\?\s*"https:\/\/open\.e\.189\.cn"\s*:\s*"\/\/"\s*\+\s*document\.domain/g,
      JSON.stringify(PROXY_PREFIX)
    );
    resBody = resBody.replace(
      /'localhost'\s*==\s*document\.domain\s*\?\s*'https:\/\/open\.e\.189\.cn'\s*:\s*'\/\/'\s*\+\s*document\.domain/g,
      JSON.stringify(PROXY_PREFIX)
    );
    // ① 全局 config 里的字面量（关键）
    resBody = resBody.replace(
      /domain\s*:\s*"https:\/\/open\.e\.189\.cn"/g,
      `domain:${JSON.stringify(PROXY_PREFIX)}`
    );
    resBody = resBody.replace(
      /domain\s*:\s*'https:\/\/open\.e\.189\.cn'/g,
      `domain:${JSON.stringify(PROXY_PREFIX)}`
    );
    // 兜底：残留的 "//"+document.domain
    resBody = resBody.replace(/"\/\/"\s*\+\s*document\.domain/g, JSON.stringify(PROXY_PREFIX));
  }

  // 透传响应头（去掉逐跳头），并把 cookie 的 domain 改写成网关自己的
  const outHeaders = {};
  for (const [k, v] of upstreamRes.headers) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (key === "set-cookie") continue; // 单独处理
    if (key === "cache-control" || key === "expires" || key === "etag" || key === "last-modified") continue;
    outHeaders[key] = v;
  }
  // ── 必须 no-store ──────────────────────────────────────────
  // 上游给的是 max-age=1296000（15 天）。我们改写了 App.js 里的 domain，
  // 一旦浏览器缓存了**改写前**的版本（比如先用 curl 或改版前访问过），
  // 就会一直用旧文件直连 open.e.189.cn，表现成 CORS 报错：
  //   Access to XMLHttpRequest at 'https://open.e.189.cn/...' from origin ...
  // 代理返回的内容是动态改写的，绝不能缓存。
  outHeaders["cache-control"] = "no-store, no-cache, must-revalidate, max-age=0";
  outHeaders["pragma"] = "no-cache";
  outHeaders["expires"] = "0";
  // 让上游 CDN 也别给我们旧版本
  delete outHeaders["age"];
  delete outHeaders["ctl-cache-status"];
  const setCookies = upstreamRes.headers.getSetCookie?.() || [];
  if (setCookies.length) {
    // 改成 host-only cookie（去掉 Domain 属性），这样浏览器会把它们
    // 绑到网关域名上，代理请求才能带回来。
    outHeaders["set-cookie"] = setCookies.map((c) =>
      c.replace(/;\s*Domain=[^;]+/gi, "").replace(/;\s*Secure/gi, "")
    );
  }
  // 预览/嵌入不要被上游 CSP 拦住
  delete outHeaders["content-security-policy"];
  delete outHeaders["content-security-policy-report-only"];
  delete outHeaders["x-frame-options"];

  res.writeHead(upstreamRes.status, outHeaders);
  res.end(resBody);
}

export const TELEAGENT_PROXY_PREFIX = PROXY_PREFIX;
