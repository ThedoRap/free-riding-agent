import { directFetch } from "../net/direct-fetch.js";
import { baiduProviderConfig } from "./baidu-provider.js";

const ALLOWED_COOKIE_NAMES = new Set([
  "BAIDUID",
  "BAIDUID_BFESS",
  "HOSUPPORT",
  "HOSUPPORT_BFESS",
  "pplogid",
  "pplogid_BFESS",
  "ab_sr",
]);

const SDK_JARS = new Map();
const SDK_JAR_TTL_MS = 15 * 60_000;

function cookieEntries(req) {
  const entries = [];
  for (const segment of String(req?.headers?.cookie || "").split(";")) {
    const at = segment.indexOf("=");
    if (at <= 0) continue;
    const name = segment.slice(0, at).trim();
    if (!ALLOWED_COOKIE_NAMES.has(name)) continue;
    entries.push([name, segment.slice(at + 1).trim()]);
  }
  return entries;
}

function filteredCookie(req) {
  return cookieEntries(req).map(([name, value]) => `${name}=${value}`).join("; ");
}

function absorbSdkCookies(jar, upstream) {
  for (const raw of upstream.headers.getSetCookie?.() || []) {
    const pair = String(raw).split(";")[0];
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const name = pair.slice(0, at).trim();
    if (!ALLOWED_COOKIE_NAMES.has(name)) continue;
    jar.set(name, pair.slice(at + 1).trim());
  }
}

export function baiduSdkCookieHeader(sdkSession) {
  const jar = SDK_JARS.get(sdkSession)?.jar;
  return jar ? [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ") : "";
}

function allowedTarget(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ""));
    if (url.protocol !== "https:") return null;
    if (url.hostname === "passport.baidu.com" && (url.pathname === "/viewlog" || url.pathname.startsWith("/cap/"))) return url;
    if (url.hostname === "xlab.baidu.com" && url.pathname === "/jnmq") return url;
    return null;
  } catch {
    return null;
  }
}

function localSessionCookies(upstream) {
  const cookies = [];
  for (const raw of upstream.headers.getSetCookie?.() || []) {
    const pair = String(raw).split(";")[0];
    const name = pair.split("=")[0].trim();
    if (!ALLOWED_COOKIE_NAMES.has(name)) continue;
    // Domain/Secure/SameSite must not be copied onto a local HTTP panel origin.
    cookies.push(`${pair}; Path=/; HttpOnly`);
  }
  return cookies;
}

/** Proxy only the Baidu SDK calls whose tokens are bound to the official page origin. */
export async function baiduBrowserProxyHandler(params, ctx, body, req, res, searchParams) {
  const writeJson = (status, payload) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(payload));
  };
  const provider = String(searchParams?.get("provider") || "");
  let config;
  try {
    config = baiduProviderConfig(provider);
  } catch {
    writeJson(422, { ok: false, error: { code: "unsupported_provider", message: "provider 不合法" } });
    return true;
  }
  const target = allowedTarget(searchParams?.get("url"));
  if (!target) {
    writeJson(403, { ok: false, error: { code: "baidu_proxy_forbidden", message: "不允许转发这个地址" } });
    return true;
  }
  target.searchParams.delete("provider");
  for (const key of ["refer", "referer"]) {
    if (target.searchParams.has(key)) target.searchParams.set(key, key === "refer" ? config.warmupUrl : config.referer);
  }

  const method = String(req?.method || "GET").toUpperCase();
  if (!["GET", "POST"].includes(method)) {
    writeJson(405, { ok: false, error: { code: "method_not_allowed", message: "仅支持 GET/POST" } });
    return true;
  }
  const sdkSession = String(searchParams?.get("sdkSession") || "");
  if (sdkSession && !/^[A-Za-z0-9-]{8,64}$/.test(sdkSession)) {
    writeJson(422, { ok: false, error: { code: "validation_failed", message: "sdkSession 格式不正确" } });
    return true;
  }
  const jar = sdkSession ? new Map(SDK_JARS.get(sdkSession)?.jar || []) : new Map();
  for (const [name, value] of cookieEntries(req)) jar.set(name, value);
  const cookie = sdkSession
    ? [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ")
    : filteredCookie(req);
  let payload;
  if (method === "POST") {
    payload = typeof body === "string" ? body : body && typeof body === "object" ? JSON.stringify(body) : "";
    const contentType = String(req?.headers?.["content-type"] || "");
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(payload);
      if (form.has("refer")) form.set("refer", config.warmupUrl);
      payload = form.toString();
    } else if (contentType.includes("application/json") && payload) {
      try {
        const json = JSON.parse(payload);
        if (json && typeof json === "object") {
          if ("refer" in json) json.refer = config.warmupUrl;
          if ("referer" in json) json.referer = config.referer;
          payload = JSON.stringify(json);
        }
      } catch {
        // The upstream, not this proxy, validates malformed bodies.
      }
    }
  }

  try {
    const upstream = await directFetch(target.toString(), {
      method,
      headers: {
        Accept: String(req?.headers?.accept || "*/*"),
        ...(req?.headers?.["content-type"] ? { "Content-Type": String(req.headers["content-type"]) } : {}),
        ...(req?.headers?.["user-agent"] ? { "User-Agent": String(req.headers["user-agent"]) } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        Origin: config.referer.replace(/\/$/, ""),
        Referer: config.referer,
      },
      ...(method === "POST" ? { body: payload } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (sdkSession) {
      absorbSdkCookies(jar, upstream);
      SDK_JARS.set(sdkSession, { jar, at: Date.now() });
      for (const [key, value] of SDK_JARS) {
        if (Date.now() - value.at > SDK_JAR_TTL_MS) SDK_JARS.delete(key);
      }
    }
    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      "content-type": target.pathname === "/viewlog"
        ? "application/javascript; charset=utf-8"
        : upstream.headers.get("content-type") || "application/javascript; charset=utf-8",
      ...(localSessionCookies(upstream).length ? { "set-cookie": localSessionCookies(upstream) } : {}),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(buffer);
    return true;
  } catch (error) {
    writeJson(502, { ok: false, error: { code: "baidu_proxy_failed", message: error?.message || "百度 SDK 代理失败" } });
    return true;
  }
}
