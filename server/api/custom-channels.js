import {
  readCustomChannels,
  createCustomChannel,
  updateCustomChannel,
  removeCustomChannel,
  customChannelForApi,
} from "../../store/custom-channels-store.js";
import { checkOutboundUrl } from "../../net/safe-fetch.js";
import { fetchRemoteModels, testCustomChannelKey } from "../../store/custom-channel-models.js";
import { readConfig } from "../../config/settings-store.js";

/**
 * 取设置页配的全局默认中继 id。
 *
 * ── 为什么这两个 handler 必须显式读它（2026-11-04 审计 P1）──────────
 * 聊天路径（gateway/upstream.js:2043）在渠道没绑中继时会回落到「全局默认中继」，
 * 而拉模型 / 测 Key 原先只传渠道自己的 relayId、globalRelayId 恒为 null，
 * 空值时直接直连。于是同一个渠道出现语义分裂：
 *   · 聊天 → 经全局中继 → 通
 *   · 拉模型 / 测 Key → 直连 → 超时/失败
 * 而渠道表单上明确写着「留空则跟随设置页的全局默认中继」（accounts.js:1211），
 * 这句话对这两条路径是假的。用户会看到「测试 Key 失败但聊天能用」。
 */
async function defaultRelayId() {
  try {
    const config = await readConfig();
    return String(config?.defaultRelayId || "").trim() || null;
  } catch {
    return null;
  }
}

function validate(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || "").trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) return { error: "渠道名须匹配 [A-Za-z0-9._-]{1,64}" };
    out.name = name;
  }
  if (!partial || body.baseUrl !== undefined) {
    const baseUrl = String(body.baseUrl || "").trim();
    const check = checkOutboundUrl(baseUrl);
    if (!check.ok) return { error: check.reason || "baseUrl 不合法" };
    out.baseUrl = baseUrl.replace(/\/+$/, "");
  }
  if (body.protocol !== undefined || !partial) {
    out.protocol = body.protocol === "anthropic" ? "anthropic" : "openai";
  }
  if (body.auth !== undefined || !partial) {
    out.auth = body.auth === "x-api-key" ? "x-api-key" : "bearer";
  }
  if (body.apiKey !== undefined) out.apiKey = String(body.apiKey || "").trim() || null;
  // 多密钥：每项 { apiKey?, label?, keep?, apiKeyTail? }；keep 表示沿用已保存的那把
  if (body.apiKeys !== undefined) {
    if (!Array.isArray(body.apiKeys)) return { error: "apiKeys 必须是数组" };
    out.apiKeys = body.apiKeys
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => ({
        ...(typeof entry.apiKey === "string" ? { apiKey: entry.apiKey.trim() } : {}),
        ...(entry.label !== undefined ? { label: String(entry.label || "").slice(0, 64) } : {}),
        ...(entry.keep === true ? { keep: true } : {}),
        ...(entry.apiKeyTail !== undefined ? { apiKeyTail: String(entry.apiKeyTail || "") } : {}),
      }));
  }
  if (body.models !== undefined || !partial) {
    const models = Array.isArray(body.models) ? body.models : String(body.models || "").split(",");
    out.models = models.map((m) => String(m).trim()).filter(Boolean);
    if (out.models.length === 0) return { error: "至少填写一个模型 id" };
  }
  // 出网通道：空串 / null 都表示「不单独绑定，跟随全局默认中继」。
  // 不校验 relay 是否存在 —— 中继被删时该字段留空即可回落到直连，
  // 让用户在渠道页看到「中继已失效」比在这里 422 更直观。
  if (body.relayId !== undefined) {
    const relayId = String(body.relayId || "").trim();
    out.relayId = relayId || null;
  }
  return { value: out };
}

export async function listHandler() {
  const channels = await readCustomChannels({ withSecrets: true });
  return { ok: true, data: { channels: channels.map(customChannelForApi) } };
}

export async function createHandler(body) {
  const checked = validate(body || {});
  if (checked.error) return err(422, "validation_failed", checked.error);
  const channel = await createCustomChannel(checked.value);
  const saved = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === channel.id);
  return { status: 201, body: { ok: true, data: { channel: customChannelForApi(saved || channel) } } };
}

export async function updateHandler(params, body) {
  const checked = validate(body || {}, { partial: true });
  if (checked.error) return err(422, "validation_failed", checked.error);
  const channel = await updateCustomChannel(params.id, checked.value);
  if (!channel) return err(404, "not_found", "自定义渠道不存在");
  const saved = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === params.id);
  return { ok: true, data: { channel: customChannelForApi(saved || channel) } };
}

export async function removeHandler(params) {
  const ok = await removeCustomChannel(params.id);
  if (!ok) return err(404, "not_found", "自定义渠道不存在");
  return { status: 204, body: null };
}

/**
 * POST /api/custom-channels/models —— 拉取上游模型列表。
 *
 * 两种用法：
 *   1) { id }：用已保存渠道的 baseUrl/协议/密钥（编辑时用，前端拿不到明文 key）
 *   2) { baseUrl, protocol, auth, apiKey }：新增时还没保存，直接按表单参数探测
 * 两者都给时以 id 的存储配置为底、显式参数覆盖（支持"改了 URL 先试再保存"）。
 */
export async function modelsHandler(body) {
  const input = body || {};
  let stored = null;
  if (input.id) {
    stored = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === input.id);
    if (!stored) return err(404, "not_found", "自定义渠道不存在");
  }

  const params = {
    baseUrl: input.baseUrl !== undefined ? input.baseUrl : stored?.baseUrl,
    protocol: input.protocol !== undefined ? input.protocol : stored?.protocol,
    auth: input.auth !== undefined ? input.auth : stored?.auth,
    // 出网通道：表单显式传的优先，其次已保存渠道上绑定的中继。
    // 被墙的上游必须靠中继才拉得到目录，否则「填对地址也一直失败」。
    relayId: input.relayId !== undefined ? input.relayId : (stored?.relayId || null),
    // 渠道没绑时回落设置页的全局默认中继，与聊天路径同口径
    globalRelayId: await defaultRelayId(),
  };
  // 显式传了 apiKey 且非空则用新的；否则回落到已保存的第一把可用密钥
  const typedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  params.apiKey = typedKey || stored?.apiKeys?.[0]?.apiKey || stored?.apiKey || null;

  if (!params.baseUrl) return err(422, "validation_failed", "缺少 baseUrl");
  const check = checkOutboundUrl(String(params.baseUrl));
  if (!check.ok) return err(422, "validation_failed", check.reason || "baseUrl 不合法");

  const result = await fetchRemoteModels(params);
  // 拉取失败不算服务端错误：返回 200 + ok:false，前端据此提示手动填写
  return { ok: true, data: result };
}

function err(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}

/**
 * POST /api/custom-channels/test-key —— 测试单把 API Key 是否可用。
 *
 * 入参两种形态：
 *   1) { apiKey, baseUrl, protocol, auth }：新增时还没保存，直接用表单里的明文
 *   2) { id, apiKeyTail }：编辑已保存的 key（前端不持有明文），按尾号取回密钥
 * 多 key 渠道只测第一把无法定位是哪把失效，所以前端每行都有一个测试按钮。
 */
export async function testKeyHandler(body) {
  const input = body || {};
  let apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  let stored = null;

  if (input.id) {
    stored = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === input.id);
    if (!stored) return err(404, "not_found", "自定义渠道不存在");
    // 未指定尾号时测试第一把；指定了则精确定位那一把
    const tail = String(input.apiKeyTail || "");
    const hit = tail
      ? stored.apiKeys.find((k) => String(k.apiKeyTail) === tail)
      : stored.apiKeys[0];
    if (!hit?.apiKey) return err(422, "validation_failed", "找不到对应的密钥");
    if (!apiKey) apiKey = hit.apiKey;
  }

  if (!apiKey) return err(422, "validation_failed", "缺少 apiKey");

  const baseUrl = input.baseUrl !== undefined ? input.baseUrl : stored?.baseUrl;
  const check = checkOutboundUrl(String(baseUrl || ""));
  if (!check.ok) return err(422, "validation_failed", check.reason || "baseUrl 不合法");

  const result = await testCustomChannelKey({
    baseUrl,
    protocol: input.protocol !== undefined ? input.protocol : stored?.protocol,
    auth: input.auth !== undefined ? input.auth : stored?.auth,
    apiKey,
    // 与 modelsHandler 同口径：测试也要走聊天实际用的那条出网通道
    relayId: input.relayId !== undefined ? input.relayId : (stored?.relayId || null),
    globalRelayId: await defaultRelayId(),
  });
  // 测试失败是业务结果而非服务端错误：返回 200 + ok:false 让前端展示原因
  return { ok: true, data: result };
}
