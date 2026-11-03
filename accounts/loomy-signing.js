/**
 * Loomy 签名常量的读取（不含任何哈希运算）。
 *
 * AK/SK 是官方客户端分发的应用级密钥。取值顺序：
 *   1. 环境变量 `LOOMY_AK_ID` / `LOOMY_AK_SECRET`（部署层可覆盖，优先）
 *   2. accounts/loomy-constants.js 的内置默认常量
 * 两条都取不到就返回 null，由调用方如实报「未配置」。
 *
 * 2026-11-04：面板上的「签名常量」输入框已删除 —— 那是给排障用的临时口子，
 * 对内建常量毫无价值的普通用户是纯噪音。改为内置后开箱即可用；
 * 上游若轮换，改 loomy-constants.js 或加环境变量覆盖。
 *
 * 真正的签名运算在 accounts/login-flows.js 的 loomyHeaders 里 ——
 * 与登录链路复用同一份实现，避免两处签名逻辑各自漂移。
 */

import { DEFAULT_LOOMY_AK_ID, DEFAULT_LOOMY_AK_SECRET } from "./loomy-constants.js";

/** @returns {Promise<{akId:string, akSecret:string}|null>} */
export async function loomySigningKey(meta = {}) {
  const envId = String(process.env.LOOMY_AK_ID || "").trim();
  const envSecret = String(process.env.LOOMY_AK_SECRET || "").trim();
  if (envId && envSecret) return { akId: envId, akSecret: envSecret };

  // 内置默认值（官方客户端常量）
  const builtinId = String(DEFAULT_LOOMY_AK_ID || "").trim();
  const builtinSecret = String(DEFAULT_LOOMY_AK_SECRET || "").trim();
  if (builtinId && builtinSecret) return { akId: builtinId, akSecret: builtinSecret };

  // 兼容历史：账号 meta 里若曾存过（旧版本面板填的），仍可解密使用
  const sealedId = String(meta?.akIdSealed || "").trim();
  const sealedSecret = String(meta?.akSecretSealed || "").trim();
  if (sealedId && sealedSecret) {
    try {
      const { decryptField, keyringKey } = await import("./store.js");
      const key = keyringKey();
      const akId = decryptField(key, sealedId);
      const akSecret = decryptField(key, sealedSecret);
      if (akId && akSecret) return { akId, akSecret };
    } catch {
      // 解密失败按「未配置」处理，不让它变成更奇怪的错误
    }
  }
  return null;
}
