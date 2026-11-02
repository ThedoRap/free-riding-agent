const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const PASSPORT_HOST_ONLY = new Set([
  "PASSID",
  "UBI",
  "STOKEN",
  "PTOKEN",
  "STOKEN_BFESS",
  "PTOKEN_BFESS",
  "UBI_BFESS",
  "HOSUPPORT",
  "HOSUPPORT_BFESS",
  "pplogid",
  "pplogid_BFESS",
]);
const BCE_HOST_ONLY = new Set(["XFI", "XFT", "__bce-console-referrer__"]);
const BCE_GLOBAL_SESSION = new Set(["bce-sessionid", "bce-long-term-sessionid"]);

function isPassportHost(hostname) {
  return /(^|\.)(?:passport|wappass)\.baidu\.com$/i.test(hostname);
}

function isBceHost(hostname) {
  return /(^|\.)bce\.baidu\.com$/i.test(hostname);
}

/** Normalize a copied Cookie request header without accepting control characters. */
export function normalizeBaiduCookie(raw) {
  const seen = new Set();
  const parts = [];
  for (const line of String(raw || "").split(/[\r\n]+/)) {
    const text = line.trim().replace(/^Cookie\s*:/i, "").trim();
    for (const segment of text.split(";")) {
      const at = segment.indexOf("=");
      if (at <= 0) continue;
      const name = segment.slice(0, at).trim();
      const value = segment.slice(at + 1).trim();
      const key = name.toLowerCase();
      if (!COOKIE_NAME.test(name) || !value || seen.has(key) || /[\0-\x1f\x7f]/.test(value)) continue;
      seen.add(key);
      parts.push(`${name}=${value}`);
    }
  }
  return parts.join("; ");
}

/** Send only the cookies a browser would expose to the selected Baidu host. */
export function baiduCookieHeaderForUrl(rawCookie, rawUrl) {
  const hostname = new URL(String(rawUrl)).hostname;
  const passport = isPassportHost(hostname);
  const bce = isBceHost(hostname);
  const parts = [];
  for (const pair of normalizeBaiduCookie(rawCookie).split("; ")) {
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const name = pair.slice(0, at);
    if (PASSPORT_HOST_ONLY.has(name) && !passport) continue;
    if (BCE_HOST_ONLY.has(name) && !bce) continue;
    if (!BCE_GLOBAL_SESSION.has(name) && /^(?:bce-|__cas|x-bce-|BCE_)/.test(name) && !bce) continue;
    parts.push(pair);
  }
  return parts.join("; ");
}
