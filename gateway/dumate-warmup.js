import { directFetch } from "../net/direct-fetch.js";
import { normalizeBaiduCookie, baiduCookieHeaderForUrl } from "./baidu-cookie.js";

const WEB_BASE = "https://dumate.baidu.com";
const BCE_DISPLAY_NAME = "https://bce.baidu.com/api/account/v2/displayName";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

function parseJsonp(text) {
  const body = String(text || "").trim();
  const start = body.indexOf("(");
  const end = body.lastIndexOf(")");
  try {
    return JSON.parse(body.startsWith("{") ? body : start >= 0 && end > start ? body.slice(start + 1, end) : body);
  } catch {
    return null;
  }
}

/**
 * Reproduce the current H5 post-login session sync. The official page loads /app,
 * then calls displayName and writes __cas* plus bce-ctl-client-cookies locally.
 */
export async function warmupDumateSession(rawCookie) {
  const jar = new Map();
  const normalized = normalizeBaiduCookie(rawCookie);
  for (const pair of normalized.split(";")) {
    const at = pair.indexOf("=");
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  const cookieHeader = (url) => baiduCookieHeaderForUrl([...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; "), url);
  const absorb = (res) => {
    for (const raw of res.headers.getSetCookie?.() || []) {
      const pair = String(raw).split(";")[0];
      const at = pair.indexOf("=");
      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  };
  const visit = async (url, referer = `${WEB_BASE}/app`) => {
    let current = url;
    for (let hop = 0; hop < 4 && current; hop += 1) {
      const res = await directFetch(current, {
        headers: {
          Cookie: cookieHeader(current),
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9",
          Referer: referer,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      absorb(res);
      const location = res.headers.get("location");
      if (!location) return;
      current = new URL(location, current).toString();
    }
  };

  try {
    await visit(`${WEB_BASE}/app`);
  } catch {
    // token/get remains the final validity check.
  }

  try {
    const res = await directFetch(`${BCE_DISPLAY_NAME}?callback=__dumate_jp1&_=1`, {
      headers: {
        Cookie: cookieHeader(BCE_DISPLAY_NAME),
        "User-Agent": UA,
        Accept: "*/*",
        "Accept-Language": "zh-CN,zh;q=0.9",
        Referer: `${WEB_BASE}/app`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    absorb(res);
    const body = parseJsonp(await res.text());
    if (body?.success && body?.result?.hasLogin) {
      const cookies = body?.result?.cookies || {};
      for (const [name, value] of Object.entries(cookies)) {
        if (name.startsWith("__cas") || name === "bce-ctl-client-cookies") {
          jar.set(name, encodeURIComponent(String(value)));
        }
      }
    }
  } catch {
    // Older valid cookies may not need this sync; getDumateToken decides below.
  }

  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
