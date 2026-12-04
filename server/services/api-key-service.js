import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { readConfig, writeConfig, hashApiKey } from "../../config/settings-store.js";
import { tokenTail } from "../../util/token.js";

/**
 * 多 API Key：每个 key 可单独限制可用模型。
 *
 * 兼容旧配置：config.gatewayApiKeyHash 视为一个不限制模型的 legacy key。
 *
 * ── 明文留存（★ 2026-11-23 更正）
 *   本文件头原本写着「明文 key 只在创建时返回一次；落盘只存 sha256 哈希与尾号」，
 *   与下方 normalizeRecord / createKey / rotateKey 的实现直接矛盾：
 *   那三处都把 `key: plaintext` 写进配置，面板的「查看」按钮也确实能随时回显。
 *   真实契约是：**自建网关落盘明文、可随时回看**；只有 legacy key
 *   （gatewayApiKeyHash 那条路径）没有明文，因而无法回显。
 *   这句旧注释会让人误判前端文案「仍可点查看回看」是造假，故更正。
 */

function normalizeRecord(raw) {
  return {
    id: String(raw.id),
    name: String(raw.name || "key"),
    keyHash: String(raw.keyHash || ""),
    tail: String(raw.tail || ""),
    // 明文落盘（用户要求创建后可再次查看）；legacy key 没有明文
    key: raw.key ? String(raw.key) : "",
    // [] 是合法状态 = 该 Key 拒绝调用一切模型；缺字段才回退全部
    models: Array.isArray(raw.models) ? raw.models.map(String) : ["*"],
    enabled: raw.enabled !== false,
    createdAt: raw.createdAt || null,
  };
}

async function loadKeys(config) {
  const keys = Array.isArray(config.apiKeys) ? config.apiKeys.map(normalizeRecord) : [];
  if (config.gatewayApiKeyHash && !keys.some((k) => k.id === "legacy")) {
    keys.unshift({
      id: "legacy",
      name: "legacy",
      keyHash: config.gatewayApiKeyHash,
      tail: config.gatewayApiKeyHint || "",
      models: ["*"],
      enabled: true,
      createdAt: null,
    });
  }
  return keys;
}

async function persistKeys(config, keys) {
  await writeConfig({ ...config, apiKeys: keys.filter((k) => k.id !== "legacy") });
}

export async function listKeys() {
  const config = await readConfig();
  const keys = await loadKeys(config);
  return keys.map((key) => ({
    id: key.id,
    name: key.name,
    tail: key.tail,
    key: key.key || null,
    models: key.models,
    enabled: key.enabled,
    createdAt: key.createdAt,
  }));
}

export async function createKey({ name, models, key }) {
  const config = await readConfig();
  const keys = await loadKeys(config);
  // 自定义 key：8-128 位字母数字与 -_；缺省随机生成 sk-fgw-...
  let plaintext = "";
  const custom = String(key || "").trim();
  if (custom) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(custom)) {
      const err = new Error("自定义 Key 只允许字母、数字、- 与 _，长度 8-128");
      err.status = 422;
      throw err;
    }
    const probe = hashApiKey(custom);
    if (keys.some((k) => k.keyHash === probe)) {
      const err = new Error("该自定义 Key 已存在，请换一个");
      err.status = 409;
      throw err;
    }
    plaintext = custom;
  } else {
    plaintext = `sk-fgw-${randomBytes(24).toString("base64url")}`;
  }
  const record = {
    id: `key-${randomBytes(6).toString("hex")}`,
    name: String(name || "new-key").slice(0, 64),
    keyHash: hashApiKey(plaintext),
    tail: tokenTail(plaintext),
    key: plaintext,
    models: Array.isArray(models) ? models.map(String) : ["*"],
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  keys.push(record);
  await persistKeys(config, keys);
  return { key: plaintext, record: { ...record, keyHash: undefined } };
}

export async function deleteKey(id) {
  const config = await readConfig();
  const keys = await loadKeys(config);
  if (id === "legacy") {
    const remaining = keys.filter((key) => key.id !== "legacy");
    await writeConfig({
      ...config,
      gatewayApiKeyHash: null,
      gatewayApiKeyHint: null,
      apiKeys: remaining,
    });
    return true;
  }
  const next = keys.filter((key) => key.id !== id);
  if (next.length === keys.length) return false;
  await persistKeys(config, next);
  return true;
}

export async function setKeyEnabled(id, enabled) {
  if (id === "legacy") return false;
  const config = await readConfig();
  const keys = await loadKeys(config);
  const key = keys.find((k) => k.id === id);
  if (!key) return false;
  key.enabled = Boolean(enabled);
  await persistKeys(config, keys);
  return true;
}

/**
 * 重置 Key 密钥：生成新明文（或用自定义），同一条记录换 keyHash/tail/key。
 * 给「明文留存功能上线前创建的旧 Key」用——哈希无法还原明文，重置是唯一补救，
 * 名称/分组/开关全保留，旧密钥立即失效。
 */
export async function rotateKey(id, { key } = {}) {
  if (id === "legacy") return null;
  const config = await readConfig();
  const keys = await loadKeys(config);
  const record = keys.find((k) => k.id === id);
  if (!record) return null;
  let plaintext = "";
  const custom = String(key || "").trim();
  if (custom) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(custom)) {
      const err = new Error("自定义 Key 只允许字母、数字、- 与 _，长度 8-128");
      err.status = 422;
      throw err;
    }
    const probe = hashApiKey(custom);
    if (keys.some((k) => k.id !== id && k.keyHash === probe)) {
      const err = new Error("该自定义 Key 已存在，请换一个");
      err.status = 409;
      throw err;
    }
    plaintext = custom;
  } else {
    plaintext = `sk-fgw-${randomBytes(24).toString("base64url")}`;
  }
  record.keyHash = hashApiKey(plaintext);
  record.tail = tokenTail(plaintext);
  record.key = plaintext;
  await persistKeys(config, keys);
  return { key: plaintext, record: { ...record, keyHash: undefined } };
}

/** 编辑 Key 的名称 / 模型限制。返回更新后的记录（不含哈希）。 */
export async function updateKey(id, { name, models } = {}) {
  if (id === "legacy") return null;
  const config = await readConfig();
  const keys = await loadKeys(config);
  const key = keys.find((k) => k.id === id);
  if (!key) return null;
  if (name !== undefined) key.name = String(name).trim().slice(0, 64) || key.name;
  if (models !== undefined) {
    key.models = Array.isArray(models) ? models.map(String) : ["*"];
  }
  await persistKeys(config, keys);
  return { id: key.id, name: key.name, tail: key.tail, models: key.models, enabled: key.enabled, createdAt: key.createdAt };
}

/** 校验明文 key，返回记录或 null。哈希逐条恒时比对，避免短路时序泄露命中位置。 */
export async function verifyKey(candidate) {
  if (!candidate) return null;
  const config = await readConfig();
  const keys = await loadKeys(config);
  const hash = hashApiKey(candidate);
  let hit = null;

  for (const key of keys) {
    // 与 verifyApiKey 同法：sha256 归一再 timingSafeEqual，长度不匹配也不提前退出
    const a = createHash("sha256").update(hash, "utf8").digest();
    const b = createHash("sha256").update(String(key.keyHash || ""), "utf8").digest();
    if (key.enabled && timingSafeEqual(a, b)) hit = key;
  }
  return hit ? { ...hit, keyHash: undefined } : null;
}

/** 判断 key 是否有权使用某个模型名（支持完整 id、裸 id、family、group 名）。 */
export function modelAllowed(record, modelInput) {
  if (!record) return false;
  const models = record.models || ["*"];
  if (models.includes("*")) return true;
  const raw = String(modelInput || "").trim();
  if (!raw) return false;
  const noGroup = raw.replace(/^group\//, "");
  const slash = raw.indexOf("/");
  const bare = slash >= 0 ? raw.slice(slash + 1) : raw;
  const family = slash >= 0 ? raw.slice(0, slash) : "";
  return models.some((entry) => {
    const allowed = String(entry);
    // 分组对外是裸名称，但旧配置可能写成 group/<名称>；两个方向都视为同一模型。
    const allowedNoGroup = allowed.replace(/^group\//, "");
    return (
      allowed === raw ||
      allowedNoGroup === noGroup ||
      allowed === bare ||
      (family && allowed === family)
    );
  });
}

export function keyTailFromPlaintext(plaintext) {
  return tokenTail(plaintext);
}

export function fingerprint(plaintext) {
  return createHash("sha256").update(String(plaintext)).digest("hex").slice(0, 12);
}

/**
 * 清理 API Key 下已失效的分组名或自定义渠道模型引用。
 * 保持 [] 为合法空数组（绝不回退成 ["*"]），并跳过 legacy 与 ["*"] 全放行 Key。
 */
export async function pruneApiKeyModels({ groupNames = [], channelIds = [] } = {}) {
  const groupSet = new Set(
    (Array.isArray(groupNames) ? groupNames : [])
      .map((g) => String(g || "").trim().replace(/^group\//, ""))
      .filter(Boolean)
  );
  const channelSet = new Set(
    (Array.isArray(channelIds) ? channelIds : [])
      .map((c) => String(c || "").trim())
      .filter(Boolean)
  );
  if (groupSet.size === 0 && channelSet.size === 0) {
    return { updatedKeys: 0, removedCount: 0 };
  }
  const config = await readConfig();
  const keys = await loadKeys(config);
  let updatedKeys = 0;
  let removedCount = 0;
  for (const key of keys) {
    if (key.id === "legacy") continue;
    const models = Array.isArray(key.models) ? key.models : [];
    if (models.includes("*")) continue;
    const next = models.filter((entry) => {
      const s = String(entry || "");
      if (groupSet.has(s.replace(/^group\//, ""))) return false;
      for (const chId of channelSet) {
        if (s === chId || s.startsWith(`${chId}/`) || s.startsWith(`custom/${chId}/`)) {
          return false;
        }
      }
      return true;
    });
    if (next.length !== models.length) {
      removedCount += models.length - next.length;
      updatedKeys += 1;
      key.models = next;
    }
  }
  if (updatedKeys > 0) {
    await persistKeys(config, keys);
  }
  return { updatedKeys, removedCount };
}
