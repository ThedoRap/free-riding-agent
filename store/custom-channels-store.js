import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock, StoreCorruptError } from "./fs-common.js";
import { encryptField, decryptField, keyringKey } from "../accounts/store.js";
import { tokenTail } from "../util/token.js";

/**
 * 自定义接口渠道：接入任意 OpenAI / Anthropic 兼容的第三方网关。
 * API Key 使用本地 keyring 加密落盘；管理台鉴权后可随时读取明文。
 */

export const CUSTOM_CHANNELS_FILE = () => join(gatewayDir(), "custom-channels.json");
const VERSION = 1;

export function normalizeCustomChannel(raw) {
  if (!raw || typeof raw !== "object") return null;

  // 密钥支持多个：同一渠道常有多个 key（轮换 / 多额度），任一把失败可换下一把。
  // 旧配置只有单个 apiKey，读入时迁移成单元素数组，保持向后兼容。
  const keys = [];
  if (Array.isArray(raw.apiKeys)) {
    for (const entry of raw.apiKeys) {
      const key = entry && typeof entry === "object" ? String(entry.apiKey || "") : "";
      if (!key) continue;
      keys.push({
        apiKey: key,
        apiKeyTail: entry.apiKeyTail || "",
        label: entry.label ? String(entry.label).slice(0, 64) : "",
      });
    }
  }
  if (keys.length === 0 && raw.apiKey) {
    keys.push({ apiKey: String(raw.apiKey), apiKeyTail: raw.apiKeyTail || "", label: "" });
  }

  return {
    id: String(raw.id || ""),
    name: String(raw.name || ""),
    baseUrl: String(raw.baseUrl || "").replace(/\/+$/, ""),
    protocol: raw.protocol === "anthropic" ? "anthropic" : "openai",
    auth: raw.auth === "x-api-key" ? "x-api-key" : "bearer",
    apiKeys: keys,
    // 兼容字段：取第一把，便于旧代码/旧接口读取
    apiKey: keys[0]?.apiKey || null,
    apiKeyTail: keys[0]?.apiKeyTail || "",
    models: Array.isArray(raw.models) ? raw.models.map(String).filter(Boolean) : [],
    enabled: raw.enabled !== false,
    // 出网通道（2026-11-04）：自定义渠道的上游是任意的第三方网关，国内常被墙。
    // 与内置渠道不同，它没有「账号」这一层，因此中继绑在渠道自身。
    // null 表示直连（也遵循设置页的全局默认中继）。
    relayId: raw.relayId ? String(raw.relayId) : null,
    createdAt: raw.createdAt || null,
  };
}

export async function readCustomChannels({ withSecrets = false } = {}) {
  const file = CUSTOM_CHANNELS_FILE();
  const data = await readJsonStrict(file);
  if (data == null) return [];
  if (!Array.isArray(data.channels)) throw new StoreCorruptError(file);
  const keyring = withSecrets ? keyringKey() : null;
  return data.channels
    .map(normalizeCustomChannel)
    .filter(Boolean)
    .map((channel) => {
      if (!withSecrets) return channel;
      const keys = channel.apiKeys.map((entry) => ({
        ...entry,
        apiKey: entry.apiKey ? decryptField(keyring, entry.apiKey) : null,
      }));
      return {
        ...channel,
        apiKeys: keys,
        apiKey: keys[0]?.apiKey || null,
      };
    });
}

export async function writeCustomChannels(channels) {
  await withLock("custom-channels.json", async () => {
    await writeJsonAtomic(CUSTOM_CHANNELS_FILE(), { version: VERSION, channels });
  });
}

/**
 * 把传入的密钥列表规范化并加密落盘。
 * 每项可以是 { apiKey, label }（新增明文）或 { id, keep: true }（编辑时保留原密钥）。
 * 返回加密后的数组；空列表表示渠道不配置密钥。
 */
function sealKeyEntries(entries, existing = []) {
  if (!Array.isArray(entries)) return null;
  const keyring = keyringKey();
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const label = entry.label ? String(entry.label).slice(0, 64) : "";
    // 保留原有密钥（编辑时不回传明文）
    if (entry.keep === true && entry.id) {
      const prev = existing.find((e) => e.apiKeyTail === entry.id || e.label === entry.id);
      if (prev) {
        out.push({ apiKey: prev.apiKey, apiKeyTail: prev.apiKeyTail, label: label || prev.label });
        continue;
      }
    }
    const plain = typeof entry.apiKey === "string" ? entry.apiKey.trim() : "";
    if (!plain) continue;
    out.push({ apiKey: encryptField(keyring, plain), apiKeyTail: tokenTail(plain), label });
  }
  return out;
}

export async function createCustomChannel({ name, baseUrl, protocol, auth, apiKey, apiKeys, models, relayId = null }) {
  const channels = await readCustomChannels();
  const sealed = sealKeyEntries(
    Array.isArray(apiKeys) ? apiKeys : apiKey ? [{ apiKey }] : []
  ) || [];
  const channel = {
    id: `ch-${randomBytes(6).toString("hex")}`,
    name,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    protocol: protocol === "anthropic" ? "anthropic" : "openai",
    auth: auth === "x-api-key" ? "x-api-key" : "bearer",
    apiKeys: sealed,
    apiKey: sealed[0]?.apiKey || null,
    apiKeyTail: sealed[0]?.apiKeyTail || "",
    models,
    enabled: true,
    // 出网通道：渠道级绑定，null = 跟随全局默认中继 / 直连
    relayId: relayId ? String(relayId) : null,
    createdAt: new Date().toISOString(),
  };
  channels.push(channel);
  await writeCustomChannels(channels);
  return channel;
}

export async function updateCustomChannel(id, patch) {
  const channels = await readCustomChannels();
  const channel = channels.find((c) => c.id === id);
  if (!channel) return null;
  if (patch.name !== undefined) channel.name = String(patch.name);
  if (patch.baseUrl !== undefined) channel.baseUrl = String(patch.baseUrl).replace(/\/+$/, "");
  if (patch.protocol !== undefined) channel.protocol = patch.protocol === "anthropic" ? "anthropic" : "openai";
  if (patch.auth !== undefined) channel.auth = patch.auth === "x-api-key" ? "x-api-key" : "bearer";

  const keyring = keyringKey();
  if (Array.isArray(patch.apiKeys)) {
    // 编辑整组密钥：keep:true + apiKeyTail 表示沿用原密钥（前端不持有明文）
    const existing = Array.isArray(channel.apiKeys) ? channel.apiKeys : [];
    const out = [];
    for (const entry of patch.apiKeys) {
      if (!entry || typeof entry !== "object") continue;
      const label = entry.label ? String(entry.label).slice(0, 64) : "";
      if (entry.keep === true) {
        const prev = existing.find((e) => e.apiKeyTail === entry.apiKeyTail);
        if (prev?.apiKey) {
          out.push({ apiKey: prev.apiKey, apiKeyTail: prev.apiKeyTail, label: label || prev.label });
        }
        continue;
      }
      const plain = typeof entry.apiKey === "string" ? entry.apiKey.trim() : "";
      if (!plain) continue;
      out.push({ apiKey: encryptField(keyring, plain), apiKeyTail: tokenTail(plain), label });
    }
    channel.apiKeys = out;
    channel.apiKey = out[0]?.apiKey || null;
    channel.apiKeyTail = out[0]?.apiKeyTail || "";
  } else if (patch.apiKey !== undefined && String(patch.apiKey).length > 0) {
    // 兼容旧调用：单密钥覆盖整组
    const sealed = { apiKey: encryptField(keyring, String(patch.apiKey)), apiKeyTail: tokenTail(String(patch.apiKey)), label: "" };
    channel.apiKeys = [sealed];
    channel.apiKey = sealed.apiKey;
    channel.apiKeyTail = sealed.apiKeyTail;
  }

  if (Array.isArray(patch.models)) channel.models = patch.models.map(String).filter(Boolean);
  if (patch.enabled !== undefined) channel.enabled = Boolean(patch.enabled);
  // 出网通道：显式传 null/"" 表示取消绑定（回落全局默认中继）
  if (patch.relayId !== undefined) {
    channel.relayId = patch.relayId ? String(patch.relayId) : null;
  }
  await writeCustomChannels(channels);
  return channel;
}

export async function removeCustomChannel(id) {
  const channels = await readCustomChannels();
  const next = channels.filter((c) => c.id !== id);
  await writeCustomChannels(next);
  return next.length !== channels.length;
}

export function customChannelForApi(channel) {
  const keys = Array.isArray(channel.apiKeys) ? channel.apiKeys : [];
  return {
    id: channel.id,
    name: channel.name,
    baseUrl: channel.baseUrl,
    protocol: channel.protocol,
    auth: channel.auth,
    // 管理台已鉴权：按用户要求同时返回明文，便于随时读取与复制。
    apiKeys: keys.map((entry, index) => ({
      index,
      apiKey: entry.apiKey || null,
      apiKeyTail: entry.apiKeyTail || "",
      label: entry.label || "",
    })),
    apiKeyCount: keys.length,
    apiKeyTail: channel.apiKeyTail || "",
    apiKeySet: keys.length > 0,
    models: channel.models,
    enabled: channel.enabled !== false,
    // 出网通道：null 表示跟随全局默认中继 / 直连
    relayId: channel.relayId || null,
    createdAt: channel.createdAt || null,
  };
}

/** 解析 custom/<channelId>/<model> 或 <channelId>/<model>。 */
export async function resolveCustomModel(modelInput) {
  const raw = String(modelInput || "").trim();
  const channels = await readCustomChannels({ withSecrets: true });
  for (const channel of channels) {
    if (!channel.enabled) continue;
    const prefixes = [`custom/${channel.id}/`, `${channel.id}/`];
    for (const prefix of prefixes) {
      if (!raw.startsWith(prefix)) continue;
      const modelId = raw.slice(prefix.length);
      if (!channel.models.includes(modelId)) continue;
      return { channel, modelId, fullId: `custom/${channel.id}/${modelId}` };
    }
  }
  return null;
}
