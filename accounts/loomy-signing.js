/**
 * Loomy 签名常量的读取（不含任何哈希运算）。
 *
 * AK/SK 是官方客户端分发的应用级密钥。按安全规范源码里不留字面量，
 * 取值顺序：
 *   1. 环境变量 `LOOMY_AK_ID` / `LOOMY_AK_SECRET`（部署层注入）
 *   2. 用户在账号页填过的值（加密存在账号 meta 里，解密后传进来）
 * 两条都取不到就返回 null，由调用方如实报「未配置」。
 *
 * 真正的签名运算在 accounts/login-flows.js 的 loomyHeaders 里 ——
 * 与登录链路复用同一份实现，避免两处签名逻辑各自漂移。
 */

/** @returns {Promise<{akId:string, akSecret:string}|null>} */
export async function loomySigningKey(meta = {}) {
  const envId = String(process.env.LOOMY_AK_ID || "").trim();
  const envSecret = String(process.env.LOOMY_AK_SECRET || "").trim();
  if (envId && envSecret) return { akId: envId, akSecret: envSecret };

  // 账号 meta 里若存过（用户手动填的），尝试解密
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
