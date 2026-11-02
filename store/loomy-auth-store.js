import { join } from "node:path";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock } from "./fs-common.js";
import { keyringKey, encryptField, decryptField } from "../accounts/store.js";

/**
 * Loomy 账号服务签名常量（AK/SK）的本地加密存储。
 * 优先环境变量；环境变量缺失时读取这里（AES-256-GCM，密钥在本机 keyring）。
 */

const FILE = () => join(gatewayDir(), "loomy-auth.json");

export async function readLoomyCredentials() {
  const data = await readJsonStrict(FILE());
  if (!data || typeof data !== "object") return null;
  const key = keyringKey();
  const akId = decryptField(key, data.akId);
  const akSecret = decryptField(key, data.akSecret);
  if (!akId || !akSecret) return null;
  return { akId, akSecret };
}

export async function writeLoomyCredentials(akId, akSecret) {
  const key = keyringKey();
  await withLock("loomy-auth.json", async () => {
    await writeJsonAtomic(FILE(), {
      version: 1,
      akId: encryptField(key, String(akId)),
      akSecret: encryptField(key, String(akSecret)),
    });
  });
}

export async function clearLoomyCredentials() {
  await withLock("loomy-auth.json", async () => {
    await writeJsonAtomic(FILE(), { version: 1, akId: null, akSecret: null });
  });
}
