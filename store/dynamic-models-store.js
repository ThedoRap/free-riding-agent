import { join } from "node:path";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock } from "./fs-common.js";

/**
 * 上游动态模型目录缓存。只保存模型 id/名称/协议/倍率等元数据，
 * 不保存任何账号凭据。
 */

const FILE = () => join(gatewayDir(), "dynamic-models.json");
const STORAGE_VERSION = 1;

export async function readDynamicModels() {
  const data = await readJsonStrict(FILE());
  if (!data || typeof data !== "object" || !data.providers || typeof data.providers !== "object") {
    return { version: STORAGE_VERSION, providers: {} };
  }
  return { version: STORAGE_VERSION, providers: data.providers };
}

export async function saveDynamicProviderModels(providerId, models) {
  const current = await readDynamicModels();
  const next = {
    version: STORAGE_VERSION,
    providers: {
      ...current.providers,
      [providerId]: {
        updatedAt: new Date().toISOString(),
        models: Array.isArray(models) ? models : [],
      },
    },
  };
  await withLock("dynamic-models.json", async () => {
    await writeJsonAtomic(FILE(), next);
  });
  return next.providers[providerId];
}

export async function clearDynamicProviderModels(providerId) {
  const current = await readDynamicModels();
  const providers = { ...current.providers };
  delete providers[providerId];
  await withLock("dynamic-models.json", async () => {
    await writeJsonAtomic(FILE(), { version: STORAGE_VERSION, providers });
  });
}
