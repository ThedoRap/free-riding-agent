import { directFetch } from "../net/direct-fetch.js";
import { zcodeStartPlanModels } from "../models/catalog/zcode-start-plan.js";
import { zcodeQuotaPlanModels } from "../models/catalog/zcode-quota-plan.js";

/**
 * ZCode 双渠道的**上游模型列表接口**（2026-10-26 实测）：
 *   GET https://open.bigmodel.cn/api/paas/v4/models   （BigModel API Key，Bearer）
 *   GET https://api.z.ai/api/paas/v4/models           （Z.AI API Key，Bearer/x-api-key）
 * 返回 OpenAI 目录形态 {object:"list", data:[{id:"glm-4.6",owned_by:"z-ai"}]}。
 *
 * ── 大小写陷阱 ──────────────────────────────────────────────
 * 平台目录的 id 是**小写**（glm-4.6），但 coding-plan 推理链路（ZCode 客户端
 * 与网关静态目录）用的是**大写驼峰**（GLM-4.7 / GLM-5.3-Flash）。动态刷新时
 * 凡与静态目录大小写不敏感匹配的 id，一律沿用静态目录的写法——否则模型列表
 * 里会出现「点了就 4xx」的条目（parseOpenCodeModels 的同款教训）。
 * 静态目录没有的新模型按上游原样加入。
 */

const ENDPOINTS = {
  "zcode-zai": "https://api.z.ai/api/paas/v4/models",
  "zcode-bigmodel": "https://open.bigmodel.cn/api/paas/v4/models",
};

/** 静态目录里该渠道已有的 id（用于大小写归一）。 */
const STATIC_IDS = {
  "zcode-zai": ["GLM-5.3-Flash", "GLM-5.3", "GLM-5.2", "GLM-5-Turbo", "GLM-5.1", "GLM-4.7"],
  "zcode-bigmodel": ["GLM-5.3-Flash", "GLM-5.3", "GLM-5.2", "GLM-5-Turbo", "GLM-5.1", "GLM-4.7"],
};

function normalizeCase(id, staticIds) {
  const hit = staticIds.find((s) => s.toLowerCase() === String(id).toLowerCase());
  return hit || String(id);
}

/** 套餐平面渠道的静态模型表（这些渠道没有上游目录接口，见 zcodeModels 的说明）。 */
function quotaPlanModelsFor(providerId) {
  if (providerId === "zcode-start-plan") return zcodeStartPlanModels;
  if (providerId === "zcode-offpeak" || providerId === "zcode-highspeed") return zcodeQuotaPlanModels;
  return zcodeStartPlanModels;
}

export async function zcodeModels(providerId, token) {
  const url = ENDPOINTS[providerId];
  if (!url) {
    // 套餐平面（Start Plan / Idle / Highspeed）没有独立的模型目录接口：
    // 上游的 /paas/v4/models 只认 API Key 通道。旧实现在这里抛「渠道或凭据缺失」，
    // 刷新一次就把静态表冲成空列表（线上表现为「获取模型什么都没有」）。
    // 套餐渠道直接回落静态表——它本来就是按 plan 实拉结果对齐过的。
    return quotaPlanModelsFor(providerId).map((m) => ({ id: m.id, name: m.name, format: "anthropic" }));
  }
  if (!token) throw new Error("ZCode 模型列表：凭据缺失");
  const res = await directFetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 403) {
    throw new Error("ZCode 凭证被拒绝（401/403），请重登或重导 API Key");
  }
  if (!res.ok || !json) throw new Error(`ZCode 模型列表查询失败（HTTP ${res.status}）`);
  const list = Array.isArray(json?.data) ? json.data : [];
  const staticIds = STATIC_IDS[providerId] || [];
  const models = list
    .map((m) => String(m?.id || "").trim())
    .filter(Boolean)
    .filter((id) => /^glm/i.test(id)) // coding 家族；绘画/视频等非对话模型不进列表
    .map((id) => normalizeCase(id, staticIds))
    .map((id) => ({ id, name: id, format: "anthropic" }));
  // 静态目录有而上游列表没有的（如 Flash 变体）保留，避免刷新后列表反而变短
  for (const sid of staticIds) {
    if (!models.some((m) => m.id.toLowerCase() === sid.toLowerCase())) {
      models.push({ id: sid, name: sid, format: "anthropic" });
    }
  }
  return models;
}
