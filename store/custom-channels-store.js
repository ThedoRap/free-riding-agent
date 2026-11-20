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

/**
 * 渠道能力（2026-11-05）：
 *   chat   —— OpenAI / Anthropic 兼容对话（原有唯一形态）
 *   image  —— 生图（/v1/images/generations、/v1/images/edits）
 *   search —— 搜索（/v1/search）
 *
 * 以前一份自定义渠道只能跑对话，用户手上的生图 / 搜索 API 在网关里没有任何落点。
 * 加一层 kind 后三种能力共用同一套 baseUrl + 多密钥 + 中继配置，路由按能力分流。
 */
export const CHANNEL_KINDS = ["chat", "image", "search"];

function normalizeKind(raw) {
  return raw === "image" || raw === "search" ? raw : "chat";
}

/** 鉴权头：bearer / x-api-key / custom（自定义头名，见 authHeader）。 */
function normalizeAuth(raw) {
  return raw === "x-api-key" || raw === "custom" ? raw : "bearer";
}

/**
 * 自定义渠道图标的存储上限（2026-11-20，用户报「自定义渠道能不能手动上传icon」）。
 *
 * ── 为什么存 data URL 而不落磁盘
 *   落磁盘要新增上传路由 + 用户可写的静态目录 + 清理孤儿文件（删渠道时同步删图），
 *   而现在没有任何「用户可写文件」的目录约定 —— 引入一个就得考虑路径穿越、
 *   权限、备份，以及「accounts 与图片不同步」。data URL 直接进
 *   custom-channels.json：随渠道一起增删改，天然同步，也不需要新静态路由
 *   （前端 <img src="data:…"> 直接显示）。
 *
 * ── 上限 256KB 的来由
 *   图标在界面上最大只渲染到 32px 盒（channelLogo 的 box = size + 14）。
 *   即便 4x 屏也只需要 128×128。用户上传的原图常有 1–2MB，直接存会让
 *   custom-channels.json 膨胀（几十个渠道就是几十 MB，每次读配置都要全量解析）。
 *   所以服务端硬限 256KB —— 前端选择文件时先裁剪压缩（accounts.js 的 readIconFile），
 *   服务端这道是**兜底防线**，防的是绕过前端直接打 API。
 */
export const ICON_MAX_BYTES = 256 * 1024;

/**
 * 只接受位图的 data URL。
 * 白名单而非黑名单：`data:text/html`、`data:image/svg+xml` 里内嵌脚本都
 * 可能在 <img> 之外的上下文中被当成文档执行，这里只放行确定安全的位图类型。
 * SVG 一并排除 —— 它本质上是可以带 <script> 的 XML 文档。
 */
const ICON_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/;

/**
 * 校验并归一化渠道图标。
 * @returns {string|null} 合法 data URL；空值返回 null（= 用内置兜底图形）
 * @throws {Error} 形状不合法或超限。code="validation_failed"，调用方应转 400
 *                 而不是静默丢弃 —— 用户上传了却看不到图，会以为功能没做。
 */
export function normalizeIcon(raw) {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim();
  if (value === "") return null;
  if (!ICON_DATA_URL_RE.test(value)) {
    const err = new Error("图标必须是 png / jpeg / gif / webp 的 base64 data URL");
    err.code = "validation_failed";
    throw err;
  }
  // base64 长度 ≈ 4/3 × 原始字节，再留一点余量。按字符串长度判，避免解一次 base64。
  if (value.length > ICON_MAX_BYTES * 1.4) {
    const err = new Error(`图标过大（上限 ${Math.round(ICON_MAX_BYTES / 1024)}KB）`);
    err.code = "validation_failed";
    throw err;
  }
  return value;
}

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
    kind: normalizeKind(raw.kind),
    // 端点路径覆盖：生图 / 搜索上游的路径各家不同（Tavily 是 /search、
    // Brave 是 /res/v1/web/search…），留空按 kind 的默认路径拼接。
    endpoint: String(raw.endpoint || "").trim(),
    auth: normalizeAuth(raw.auth),
    // auth === "custom" 时使用的头名（Brave 的 X-Subscription-Token 这类）
    authHeader: String(raw.authHeader || "").trim(),
    apiKeys: keys,
    // 兼容字段：取第一把，便于旧代码/旧接口读取
    apiKey: keys[0]?.apiKey || null,
    apiKeyTail: keys[0]?.apiKeyTail || "",
    models: Array.isArray(raw.models) ? raw.models.map(String).filter(Boolean) : [],
    enabled: raw.enabled !== false,
    /**
     * 用户上传的渠道图标（data URL，2026-11-20）。
     * 读取侧**不校验**：历史值即便不合法也原样带回，否则一次格式收紧
     * 就会让已有渠道的图标凭空消失（宁可显示不出来，也不要静默丢数据）。
     * 校验只发生在写入路径（createCustomChannel / updateCustomChannel）。
     */
    icon: raw.icon ? String(raw.icon) : null,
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

export async function createCustomChannel({ name, baseUrl, protocol, kind, endpoint, auth, authHeader, apiKey, apiKeys, models, relayId = null, icon = null }) {
  const channels = await readCustomChannels();
  const sealed = sealKeyEntries(
    Array.isArray(apiKeys) ? apiKeys : apiKey ? [{ apiKey }] : []
  ) || [];
  const channel = {
    id: `ch-${randomBytes(6).toString("hex")}`,
    name,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    protocol: protocol === "anthropic" ? "anthropic" : "openai",
    kind: normalizeKind(kind),
    endpoint: String(endpoint || "").trim(),
    auth: normalizeAuth(auth),
    authHeader: String(authHeader || "").trim(),
    apiKeys: sealed,
    apiKey: sealed[0]?.apiKey || null,
    apiKeyTail: sealed[0]?.apiKeyTail || "",
    models: Array.isArray(models) ? models.map(String).filter(Boolean) : [],
    enabled: true,
    // 用户上传的图标（data URL）。normalizeIcon 在非法/超限时抛 validation_failed，
    // 由 API 层转 400 —— 不能静默存空，用户会以为上传成功。
    icon: normalizeIcon(icon),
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
  if (patch.kind !== undefined) channel.kind = normalizeKind(patch.kind);
  if (patch.endpoint !== undefined) channel.endpoint = String(patch.endpoint || "").trim();
  if (patch.auth !== undefined) channel.auth = normalizeAuth(patch.auth);
  if (patch.authHeader !== undefined) channel.authHeader = String(patch.authHeader || "").trim();
  // 图标：undefined = 不改；null/"" = 清除（回落到内置几何图形）；
  // 字符串 = 覆盖。非法形状在 normalizeIcon 里抛 validation_failed。
  if (patch.icon !== undefined) channel.icon = normalizeIcon(patch.icon);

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
    kind: channel.kind || "chat",
    endpoint: channel.endpoint || "",
    auth: channel.auth,
    authHeader: channel.authHeader || "",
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
    // 用户上传的图标（data URL）。前端 channelLogo 优先用它，没有则退几何图形。
    icon: channel.icon || null,
    // 出网通道：null 表示跟随全局默认中继 / 直连
    relayId: channel.relayId || null,
    createdAt: channel.createdAt || null,
  };
}

/** 解析 custom/<channelId>/<model> 或 <channelId>/<model>（仅对话渠道）。 */
export async function resolveCustomModel(modelInput) {
  const raw = String(modelInput || "").trim();
  const channels = await readCustomChannels({ withSecrets: true });
  for (const channel of channels) {
    // 生图 / 搜索渠道的模型 id 不能进对话路径：它们走 /v1/images/* 与 /v1/search
    if (!channel.enabled || channel.kind !== "chat") continue;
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

/**
 * 解析生图 / 搜索请求要走的自定义渠道。
 *
 * 选择顺序（都限定 kind 与 enabled）：
 *   1) 显式 channelId（客户端可用 ?channel=ch-xxx 指定）
 *   2) model 形如 custom/<id>/<model> 或 <id>/<model>，且该渠道 models 含此模型
 *   3) model 命中某渠道的 models 列表（裸 id）
 *   4) 第一个启用的同类渠道（搜索这类请求通常不带 model，靠这一步兜底）
 *
 * 返回 { channel, modelId, fullId } 或 null；modelId 可能为空串（请求不带 model）。
 */
export async function resolveEndpointChannel(kind, { model = "", channelId = "" } = {}) {
  const target = kind === "image" || kind === "search" ? kind : "chat";
  const channels = (await readCustomChannels({ withSecrets: true })).filter(
    (channel) => channel.enabled && channel.kind === target
  );
  if (channels.length === 0) return null;

  const rawModel = String(model || "").trim();
  const rawChannel = String(channelId || "").trim();

  if (rawChannel) {
    const hit = channels.find((channel) => channel.id === rawChannel);
    if (!hit) return null;
    const modelId = rawModel.startsWith(`custom/${hit.id}/`) ? rawModel.slice(`custom/${hit.id}/`.length) : rawModel;
    return { channel: hit, modelId, fullId: modelId ? `custom/${hit.id}/${modelId}` : `custom/${hit.id}` };
  }

  if (rawModel) {
    for (const channel of channels) {
      for (const prefix of [`custom/${channel.id}/`, `${channel.id}/`]) {
        if (!rawModel.startsWith(prefix)) continue;
        const modelId = rawModel.slice(prefix.length);
        if (channel.models.length > 0 && !channel.models.includes(modelId)) continue;
        return { channel, modelId, fullId: `custom/${channel.id}/${modelId}` };
      }
    }
    const byModel = channels.find((channel) => channel.models.includes(rawModel));
    if (byModel) {
      return { channel: byModel, modelId: rawModel, fullId: `custom/${byModel.id}/${rawModel}` };
    }
  }

  const fallback = channels[0];
  return {
    channel: fallback,
    modelId: rawModel || fallback.models[0] || "",
    fullId: rawModel ? `custom/${fallback.id}/${rawModel}` : `custom/${fallback.id}`,
  };
}
