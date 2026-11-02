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
