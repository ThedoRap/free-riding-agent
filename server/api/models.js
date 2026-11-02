import { modelsPayload, modelsPayloadWithCustom } from "../services/models-service.js";
import {
  refreshProviderModels,
  refreshAllModels,
  dynamicModelStatus,
} from "../services/model-refresh-service.js";

/** GET /api/models（公开只读）：内置目录 + 自定义渠道（供分组页选择成员）。 */
export async function modelsHandler() {
  return { ok: true, data: await modelsPayloadWithCustom() };
}

/** POST /api/models/refresh { provider?, force? } */
export async function refreshHandler(body) {
  const provider = body?.provider ? String(body.provider) : null;
  // force=true：绕过 OpenCode 定价页的 30 分钟进程内缓存，重新实时抓取重算倍率
  //（面板「刷新上游模型」按钮就是显式刷新，默认带 force）。
  const options = { forceRates: body?.force === true };
  try {
    if (provider) {
      const result = await refreshProviderModels(provider, options);
      return {
        ok: true,
        data: { results: [{ ...result, ok: true }], status: await dynamicModelStatus() },
      };
    }
    const results = await refreshAllModels(options);
    return { ok: true, data: { results, status: await dynamicModelStatus() } };
  } catch (err) {
    if (err.code === "model_refresh_unsupported") {
      return {
        status: 422,
        body: { ok: false, error: { code: err.code, message: err.message } },
      };
    }
    return {
      status: 502,
      body: { ok: false, error: { code: "model_refresh_failed", message: err.message || "刷新模型失败" } },
    };
  }
}
