import { createHmac } from "node:crypto";

/**
 * x-tt-passport-aid-sign —— 豆包 passport 链路的请求签名。
 *
 * ★ 2026-11-14 实测定案:扫码「确认阶段 2156 服务繁忙」的真因就是缺这个头。
 *   证据:rea-doubao-qr/verify/node-http-login.mjs P0–P3 对照 —— P0–P2(无签名,
 *   即使 csrf/ttwid/s_v_web_id/msToken/浏览器头全齐)确认阶段恒 2156/7;
 *   P3(带签名)confirmed → cookie 验证 + 额度接口全部通过。
 *
 * ── 算法来源(逐字移植 rea-doubao-qr/sdk/aid-sign.mjs,勿自创)
 *   逆向自官网 scan-login 页的 SDK bundle:async_9695.7ecef0a8.js
 *     @128306  {hmac:cx} = D.sha256, cN = (e,t,r) => `aid=${e}&path=${t}&ts=${r}`
 *     @128476  cq = e => { let {appKey:t, aid:r, host:n} = e, ... }   ← 密钥派生
 *     @129231  e.headers["x-tt-passport-aid-sign"] = p; e.params = {ts:c, ...e.params}
 *   已用官方真实抓包向量逐位对拍(见本文件底部自测;VECTOR 官方值 =
 *   848e1739f7109ea0879e1af6165a95f5ea5f8141c146fee00b2bf8f4f7ef9372)。
 *
 *   ts       = 当天 UTC 12:00:00 的 unix 秒(同一天恒定,无需每次请求刷新)
 *   SEED_hex = HMAC-SHA256(key=utf8(ts), msg=utf8(appKey)) → 64 hex
 *   K_bytes  = hexToBytes(HMAC-SHA256(key=hexToBytes(SEED_hex), msg=<0x01>))
 *   data     = `aid=${aid}&path=${path}&ts=${ts}`
 *   sign     = HMAC-SHA256(key=K_bytes, msg=utf8(data)) → 64 hex(放请求头)
 *   附带行为 = 请求 query 追加 ts=${ts}
 *
 *   注意 KDF 的坑:官方那段代码长得像 PBKDF2,但 dkLen=32 而每轮追加 32 字节,
 *   循环体只执行 1 轮 —— 别"修正"成多轮迭代。
 */

/** 豆包 flow-account / 豆包 Web 登录 SDK 的 appKey
 *  证据:官网 scan-login.5a6e0506.js@247812  appKey:"2094abfcccefaeaffd24c622475fba10" */
export const DOUBAO_APP_KEY = "2094abfcccefaeaffd24c622475fba10";

/** 官方 B(x):hex 字符串 → 字节(async_9695@5433) */
function hexToBytes(hex) {
  return Uint8Array.from((String(hex).match(/.{1,2}/g) || []).map((x) => parseInt(x, 16)));
}

/** 官方 cx = js-sha256 的 hmac(key, msg) → 小写 hex(async_9695@128306 / @216266) */
function hmacHex(key, msg) {
  return createHmac("sha256", key).update(msg).digest("hex");
}

/** 官方 cq 的密钥派生(形似 PBKDF2、实际只跑 1 轮,见文件头注释) */
export function deriveKey(appKey, ts) {
  const tsBytes = Buffer.from(String(ts), "utf8");
  const appKeyBytes = Buffer.from(String(appKey), "utf8");
  if (!appKeyBytes.length) throw new Error("appKey 不能为空");
  // 官方:(i=e, o=t, ..., cx(i,o)) → HMAC(key=ts, msg=appKey)
  const seedHex = hmacHex(tsBytes, appKeyBytes);
  // 唯一一轮:blk = [...B(""), ...salt(空), counter=1] = [0x01]
  const kHex = hmacHex(Buffer.from(hexToBytes(seedHex)), Uint8Array.from([1]));
  const key = Buffer.from(hexToBytes(kHex));
  if (key.length !== 32) throw new Error(`派生密钥长度异常: ${key.length}`);
  return key;
}

/** 签名 ts:当天 UTC 12:00:00 的 unix 秒(官方 Date.UTC(...,12,0,0,0)/1e3) */
export function computeAidSignTs(now = Date.now()) {
  const ms = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(ms)) throw new Error(`无效时间: ${now}`);
  const utcDayStartMs = Math.floor(ms / 86400000) * 86400000;
  return String(Math.floor((utcDayStartMs + 12 * 3600 * 1000) / 1000));
}

/** 官方 cD:签名用的 path 归一化(取 ? 之前;含 sso 的 host 才补 /passport/sso 前缀) */
export function normalizeAidSignPath(url, host = "") {
  const path = String(url ?? "").split("?")[0];
  const passportPrefixed = path.indexOf("/passport") === 0;
  const hostHasSso = String(host ?? "").indexOf("sso") !== -1;
  return passportPrefixed || !hostHasSso ? path : `/passport/sso${path}`;
}

/**
 * 生成 x-tt-passport-aid-sign。
 * @returns {{sign, ts, path, data}} sign 供请求头,ts 需追加到 query
 */
export function signAid({ appKey, aid, path, ts, host = "" }) {
  if (!appKey) throw new Error("缺少 appKey(官方:!appKey || !aid 时直接跳过签名)");
  if (aid === undefined || aid === null || aid === "") throw new Error("缺少 aid");
  const tsStr = String(ts ?? computeAidSignTs());
  const signedPath = normalizeAidSignPath(path, host);
  const data = `aid=${aid}&path=${signedPath}&ts=${tsStr}`;
  const key = deriveKey(appKey, tsStr);
  const sign = hmacHex(key, Buffer.from(data, "utf8"));
  return { sign, ts: tsStr, path: signedPath, data };
}

// ─────────────────── 直接运行 = 自测(官方抓包向量) ───────────────────
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const official = signAid({
    appKey: DOUBAO_APP_KEY,
    aid: "497858",
    path: "/passport/web/auth/get_oauth_token/",
    ts: "1794657600",
  });
  const expect = "848e1739f7109ea0879e1af6165a95f5ea5f8141c146fee00b2bf8f4f7ef9372";
  console.log(`官方抓包向量对拍: ${official.sign === expect ? "PASS" : "FAIL"}`);
}
