import { createCipheriv, createDecipheriv, randomBytes, randomFillSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  gatewayDir,
  readJsonStrict,
  writeJsonAtomic,
  withLock,
} from "../store/fs-common.js";

/**
 * accounts.json 存取（设计 §6.4）：access/refresh token 用 aes-256-gcm 加密落盘；
 * 密钥存 ~/.codebuddy-gateway/keyring（0600，首启生成）。
 */

export const ACCOUNTS_FILE = () => join(gatewayDir(), "accounts.json");
const KEYRING_FILE = () => join(gatewayDir(), "keyring");
const STORAGE_VERSION = 1;

/**
 * 历史 provider id → 现行 id。
 *
 * `kimi` → `kimicode`（2026-10-30 重命名）：旧 id 的账号凭据、OAuth 端点、
 * 聊天端点全都一样，只是渠道名换了 —— 直接改 id 即可，不需要重新登录。
 * 不做这一步的话：PROVIDER_MODELS 里已经没有 "kimi" 这个 key，
 * `resolveModel("kimi/kimi-k3")` 与模型页都会查不到，账号变成「有凭据但没有模型」。
 */
export const PROVIDER_ID_MIGRATIONS = { kimi: "kimicode" };
/** 把任意（可能是历史的）provider id 归一到现行 id。 */
export function migrateProviderId(value) {
  return PROVIDER_ID_MIGRATIONS[value] || value;
}

/** 原地迁移账号数组里的 provider；返回是否改动过（调用方据此决定是否落盘）。 */
export function migrateAccountProviders(accounts) {
  let changed = false;
  for (const account of accounts || []) {
    const next = migrateProviderId(account?.provider);
    if (next !== account?.provider) {
      account.provider = next;
      changed = true;
    }
  }
  return changed;
}

function ensureKeyring() {
  const path = KEYRING_FILE();
  if (existsSync(path)) {
    return Buffer.from(readFileSync(path, "utf8").trim(), "base64");
  }
  const key = randomBytes(32);
  // 同步首启写（store 初始化路径只有这一处允许 sync：进程启动时无并发）
  mkdirSync(gatewayDir(), { recursive: true });
  writeFileSync(path, key.toString("base64") + "\n", { mode: 0o600 });
  return key;
}

export function encryptField(key, plaintext) {
  const iv = randomFillSync(Buffer.alloc(12));
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${enc.toString("base64")}`;
}

export function decryptField(key, payload) {
  if (typeof payload !== "string") return null;
  const [ivB64, tagB64, dataB64] = payload.split(".");
  if (!ivB64 || !tagB64 || !dataB64) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]);
    return dec.toString("utf8");
  } catch {
    return null;
  }
}

let _key = null;
let _keyDir = null;
export function keyringKey() {
  const dir = gatewayDir();
  // 目录切换（测试隔离）或 keyring 被删除时重新加载/生成。
  if (!_key || _keyDir !== dir || !existsSync(KEYRING_FILE())) {
    _key = ensureKeyring();
    _keyDir = dir;
  }
  return _key;
}

export async function readAccounts() {
  const data = await readJsonStrict(ACCOUNTS_FILE());
  if (data == null) return [];
  if (!Array.isArray(data.accounts)) {
    const err = new Error("accounts.json 结构损坏");
    err.code = "store_corrupt";
    throw err;
  }
  const version = typeof data.version === "number" ? data.version : 1;
  if (version > STORAGE_VERSION) {
    const err = new Error(`accounts.json version ${version} 高于当前支持版本，请升级 CLI`);
    err.code = "store_version_too_new";
    throw err;
  }
  // provider id 迁移在**读取时**做（幂等、无需一次性脚本，也不怕中途崩）：
  // 落盘仍是旧 id 的账号被就地改成新 id，写回由下一次写操作自然完成。
  migrateAccountProviders(data.accounts);
  return data.accounts;
}

export async function writeAccounts(accounts) {
  await withLock("accounts.json", async () => {
    await writeJsonAtomic(ACCOUNTS_FILE(), { version: STORAGE_VERSION, accounts });
  });
}

/** 锁内重读并只合入元数据字段，避免旧快照回滚并发续期的 oauth / 凭据。 */
export async function mergeAccountsMeta(expiryById) {
  await withLock("accounts.json", async () => {
    const latest = await readAccounts();
    for (const account of latest) {
      if (!Object.hasOwn(expiryById, account.id)) continue;
      account.meta = { ...(account.meta || {}), quotaExpiry: expiryById[account.id] };
    }
    await writeJsonAtomic(ACCOUNTS_FILE(), { version: STORAGE_VERSION, accounts: latest });
  });
}

/**
 * 锁内把续期后的凭据合并进指定账号的 meta。
 *
 * 为什么不能在外面 read → 改 → writeAccounts：
 * 那三步之间锁是放开的，并发写（额度刷新写 quotaExpiry、任务写 status）
 * 会把刚换新的 token 覆盖回旧值 —— 表现就是「续签成功了，但过一会儿又 401」。
 * readAccounts / writeAccounts 各自加锁只能保证单次读写原子，
 * 保证不了「读-改-写」整体原子，所以必须整段放进同一个锁里。
 *
 * @param {string} accountId  账号 id
 * @param {Record<string, unknown>} patch  要合并进 meta 的字段
 * @returns {Promise<boolean>} 是否真的写入了（账号不存在 → false）
 */
export async function mergeAccountMetaFields(accountId, patch) {
  const id = String(accountId || "").trim();
  if (!id || !patch || typeof patch !== "object") return false;
  return withLock("accounts.json", async () => {
    const latest = await readAccounts();
    const target = latest.find((a) => a.id === id);
    if (!target) return false;
    target.meta = { ...(target.meta || {}), ...patch };
    await writeJsonAtomic(ACCOUNTS_FILE(), { version: STORAGE_VERSION, accounts: latest });
    return true;
  });
}

/**
 * 锁内把一次续期结果写进指定账号（oauth + metaPatch 一起落）。
 *
 * `applyRefreshResult` 的「锁内读—改—写」版本：读最新账号、原地应用、整块写回。
 * 用途是 MuseWeb 这类「聊天路径刚轮换了 Cookie，必须立刻落盘」的续签：调用方
 * 手里没有最新账号快照，按 id 回写才不会把并发写覆盖掉。
 *
 * `keepExpiry = true`：只换凭据，不重置到期时间。MuseWeb 的 12 小时派生凭据
 * 时钟由维护任务写入；聊天路径每次轮换 Cookie 都重置它会让维护任务永远排不到。
 * expiresIn 取账号现有 expiresAt 的剩余秒数（不到 60 秒按 60 算）；到期缺失 /
 * 已过则给 0，让它按 sealOAuth 的默认值走。
 *
 * @param {string} accountId
 * @param {object} refreshed  续期结果（sealOAuth 认的形状，可带 metaPatch）
 * @param {{ keepExpiry?: boolean }} [options]
 * @returns {Promise<boolean>} 是否真的写入了（账号不存在 / 入参为空 → false）
 */
export async function commitRefreshedCredential(accountId, refreshed, { keepExpiry = false } = {}) {
  const id = String(accountId || "").trim();
  if (!id || !refreshed || typeof refreshed !== "object") return false;
  return withLock("accounts.json", async () => {
    const latest = await readAccounts();
    const target = latest.find((a) => a.id === id);
    if (!target) return false;
    let payload = refreshed;
    if (keepExpiry) {
      const expiresAt = Date.parse(String(target?.oauth?.expiresAt || ""));
      const remaining = Number.isFinite(expiresAt) ? Math.floor((expiresAt - Date.now()) / 1000) : 0;
      payload = { ...refreshed, expiresIn: remaining > 0 ? Math.max(60, remaining) : 0 };
    }
    applyRefreshResult(target, payload);
    await writeJsonAtomic(ACCOUNTS_FILE(), { version: STORAGE_VERSION, accounts: latest });
    return true;
  });
}

/** 明文 token → 加密 oauth 字段（落盘形态） */
export function sealOAuth(key, { accessToken, refreshToken, expiresIn }) {
  const now = Date.now();
  return {
    accessToken: encryptField(key, accessToken),
    refreshToken: refreshToken ? encryptField(key, refreshToken) : null,
    expiresAt: new Date(now + Number(expiresIn || 86400) * 1000).toISOString(),
    obtainedAt: new Date(now).toISOString(),
  };
}

export function openOAuth(key, oauth) {
  return {
    accessToken: oauth?.accessToken ? decryptField(key, oauth.accessToken) : null,
    refreshToken: oauth?.refreshToken ? decryptField(key, oauth.refreshToken) : null,
    expiresAt: oauth?.expiresAt || null,
  };
}

/**
 * 把一次续期结果合回账号记录 —— `oauth` 与 `metaPatch` **必须一起落**。
 *
 * ── 为什么要有这个函数（别再各写一份）───────────────────────
 * 有些渠道的续期材料**不是** oauth 里那对 token，而是一整块塞在 meta 里的凭据
 * （CodeArts 的 AK/SK/STS + PKCE + DPoP 私钥，整块存 meta.codeartsCredential，
 * oauth.accessToken 只是它的**镜像**）。这类渠道续期时返回 `metaPatch`，调用方
 * 若只写 `account.oauth = sealOAuth(...)` 而丢掉 `metaPatch`，就会留下
 * **两个不一致的副本**：
 *
 *   · 聊天路径 `readCredential`（认 oauth 载荷）看到新凭据 → 能跑
 *   · 续期路径 `refreshCodearts`（读 meta）看到旧凭据 → 拿**用过的**一次性
 *     refresh token 去换 → 上游回 `STS5.1806 the refresh token has been used`
 *
 * 2026-10-27 线上实锤：同一账号 oauth 载荷里的 refresh token 尾号
 * `…NjTJ_O9P1GaY2qbg` 与 meta 里的 `…MetF-sbTXMEBwjSQ` 对不上，meta 那份已被
 * 消费。tasks-service / account-maintenance / quota-service 三处都犯了同一个错
 * ——凡「取到 refreshed 就落盘」的地方，一律走这里，不要再手写 sealOAuth。
 *
 * @param {object} account   账号记录（原地修改）
 * @param {object} refreshed 续期结果（sealOAuth 认的形状，可带 metaPatch）
 * @returns {object} account
 */
export function applyRefreshResult(account, refreshed) {
  if (!account || !refreshed) return account;
  account.oauth = sealOAuth(keyringKey(), refreshed);
  if (refreshed.metaPatch && typeof refreshed.metaPatch === "object") {
    account.meta = { ...(account.meta || {}), ...refreshed.metaPatch };
  }
  return account;
}

/** keyring 缺失/损坏检测：读不出有效密钥 → 报错不静默（T11b） */
export function validateKeyring() {
  const path = KEYRING_FILE();
  if (!existsSync(path)) return false;
  try {
    const key = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
    return key.length === 32;
  } catch {
    return false;
  }
}

export async function ensureDirPrivate() {
  const dir = gatewayDir();
  await fs.mkdir(dir, { recursive: true });
}
