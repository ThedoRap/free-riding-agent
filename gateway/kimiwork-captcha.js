import { directFetch } from "../net/direct-fetch.js";

/**
 * 易盾（网易网易盾 NECaptcha）透明代理。
 *
 * ── 为什么要有这层 ─────────────────────────────────────────
 * SendVerifyCode 必带 captcha.validate（REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED=20101），
 * validate 只能由易盾 SDK 在真实浏览器里生成。面板页是真实浏览器，SDK 可以直接
 * 在面板里跑——但易盾按域名绑定 captchaId：SDK 从面板 origin 发出的请求带的是
 * 面板的 Referer（127.0.0.1:18888），易盾服务端会拒绝。
 *
 * 做法：前端注入网络层 shim，把 SDK 的请求 URL 改写到本代理同源路径下；
 * 这里转发到真实易盾域名，并把 Referer 头与 query 里的 referer 参数统一改写为
 * kimi.com 官方页（captchaId 绑定的域）。SDK 代码一字节不改，混淆核心照常运行。
 */

/** captchaId 来自 kimi.com 官方页 getconf 调用（见 REVERSE.md §8.7）。 */
export const KIMIWORK_CAPTCHA_ID = "2752f01d87dc45948de1a1e0ac2b7160";
export const KIMIWORK_REFERER = "https://www.kimi.com/";

/** 允许转发的易盾域名白名单（SDK 实际会请求的全部主机，探针实测收集）。 */
const YIDUN_HOSTS = new Set([
  "c.dun.163.com",
  "c-v6.dun.163.com",
  "c.dun.163yun.com",
  "cstaticdun.126.net",
  "cstaticdun1.126.net",
  "cstaticdun-v6.126.net",
  "ir-sdk.dun.163.com",
  "ir-sdk.dun.163yun.com",
  "da.dun.163.com",
]);

/** Referer 是域名绑定的核心，固定改写；其余 query 原样透传。 */
function rewriteQuery(searchParams) {
  const out = new URLSearchParams();
  for (const [key, value] of searchParams.entries()) {
    out.set(key, key === "referer" ? KIMIWORK_REFERER : value);
  }
  return out.toString();
}

/**
 * GET|POST /api/accounts/kimiwork/captcha/:host/:a/:b(/:c)
 * JSONP 响应原样透传（SDK 校验 callback 包裹），content-type 透传。
 * 返回 true 表示已写原始响应（同 kimiworkQrImageHandler 约定）。
 */
export async function kimiworkCaptchaProxyHandler(params, ctx, body, req, res, searchParams) {
  const host = String(params?.host || "");
  const writeJson = (status, payload) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(payload));
  };
  if (!YIDUN_HOSTS.has(host)) {
    writeJson(403, { ok: false, error: { code: "captcha_host_forbidden", message: `易盾代理不允许转发 ${host || "(空)"}` } });
    return true;
  }
  const sub = [params?.s1, params?.s2, params?.s3, params?.s4, params?.s5].filter(Boolean).map(encodeURIComponent).join("/");
  if (!sub) {
    writeJson(422, { ok: false, error: { code: "validation_failed", message: "缺少易盾子路径" } });
    return true;
  }
  const upstream = `https://${host}/${sub}`;
  const query = rewriteQuery(searchParams || new URLSearchParams());
  const target = `${upstream}${query ? `?${query}` : ""}`;

  const method = String(req?.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  let payload;
  if (hasBody) {
    payload = typeof body === "string" ? body : body && typeof body === "object" ? JSON.stringify(body) : undefined;
  }
  try {
    const upstreamRes = await directFetch(target, {
      method,
      headers: {
        Referer: KIMIWORK_REFERER,
        Accept: "*/*",
        // UA 透传：易盾部分风控口径参考 UA 一致性（面板浏览器 ≈ 用户真实环境）
        ...(req?.headers?.["user-agent"] ? { "User-Agent": String(req.headers["user-agent"]) } : {}),
        // Content-Type 原样透传：ir 行为上报的编码被强改会导致服务端解析失败
        ...(payload !== undefined && req?.headers?.["content-type"] ? { "Content-Type": String(req.headers["content-type"]) } : {}),
      },
      ...(payload !== undefined ? { body: payload } : {}),
    });
    const buf = Buffer.from(await upstreamRes.arrayBuffer());
    res.writeHead(upstreamRes.status, {
      "content-type": upstreamRes.headers.get("content-type") || "application/javascript; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(buf);
    return true;
  } catch (err) {
    writeJson(502, { ok: false, error: { code: "captcha_upstream_failed", message: `易盾上游请求失败：${err?.message || err}` } });
    return true;
  }
}
