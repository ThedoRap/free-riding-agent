import { directFetch } from "../net/direct-fetch.js";

const DEFAULT_BASE = "https://agent.minimax.cn";

function minimaxBase() {
  return String(process.env.MINIMAX_AGENT_BASE_URL || "").trim().replace(/\/+$/, "") || DEFAULT_BASE;
}

/** 官方模型目录：与桌面端 OfficialModelConfigSync 同一端点与字段。 */
export async function minimaxModels(token = "") {
  const url = new URL("/mavis/api/v1/models", minimaxBase());
  url.searchParams.set("region", "cn");
  url.searchParams.set("buildEnv", "prod");
  const res = await directFetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "MiniMaxAgent",
      "X-Mavis-Agent-Id": "main",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) throw new Error(payload?.message || `MiniMax 模型目录 HTTP ${res.status}`);
  const config = payload?.providers?.find((provider) => provider?.providerId === "minimax")?.config;
  const entries = config?.models;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("MiniMax 模型目录缺少 minimax.config.models");
  }

  const result = [];
  const seen = new Set();
  const append = (id) => {
    const modelId = String(id || "").trim();
    if (!modelId || seen.has(modelId)) return;
    const model = entries[modelId];
    if (model?.enabled === false) return;
    seen.add(modelId);
    result.push({
      id: modelId,
      name: String(model?.name || modelId),
      ...(Number(model?.limit?.context) > 0 ? { maxInputTokens: Number(model.limit.context) } : {}),
      ...(Number(model?.limit?.output) > 0 ? { maxOutputTokens: Number(model.limit.output) } : {}),
      ...(model?.modalities?.input?.includes("image") ? { supportsImages: true } : {}),
    });
  };
  for (const id of Array.isArray(config.model_order) ? config.model_order : []) append(id);
  for (const id of Object.keys(entries)) append(id);
  for (const id of Array.isArray(config.whitelist) ? config.whitelist : []) append(id);
  if (result.length === 0) throw new Error("MiniMax 模型目录为空");
  return result;
}
