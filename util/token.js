import { randomBytes } from "node:crypto";

/**
 * 生成 RELAY_TOKEN / GATEWAY_API_KEY：32 字节随机 → base64url。
 * （设计 §8.2 第 3 条）
 */
export function generateToken() {
  return randomBytes(32).toString("base64url");
}

/**
 * token 尾号（后 4 位）。空值返回 null。
 * 这是全项目唯一的"尾号化"实现点——其余模块禁止自行截取。
 */
export function tokenTail(token) {
  if (typeof token !== "string" || token.length === 0) return null;
  return token.slice(-4);
}

/**
 * 解析三段式 JWT 的 exp（秒）。
 *
 * 只做 payload 解码，**不验签**：它用于「这枚 access token 还能用多久」这类
 * 本地判据，不承担身份校验职责。不是 JWT、payload 不是对象、`exp` 不是
 * **整数**（缺失 / 字符串 / NaN / Infinity / 小数 / 0 / 负数）一律返回 0
 * （= 解不出），不抛错。
 *
 * 为什么小数也不能认：`exp` 按 RFC 7519 是整数秒。`exp: 1.9e9`（浮点形态的
 * 时间戳）会被 `exp * 1000` 算成一个**小于真实到期时刻**的值、`exp: 1234.5`
 * 则是任何时间都匹配不上的垃圾值；这类畸形载荷宁可当成「解不出」，让调用方
 * 走各自的兜底口径（渠道常量 / 窗口判定），也不要拿它当权威到期时刻。
 */
export function jwtExpSeconds(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return 0;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(pad, "base64").toString("utf8"));
    const exp = payload?.exp;
    return Number.isInteger(exp) && exp > 0 ? exp : 0;
  } catch {
    return 0;
  }
}
