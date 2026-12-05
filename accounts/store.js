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
 * 锁内对指定账号做「读—改—写」。
 *
 * 这是上面那段注释的统一入口：调用方手里的账号快照可能已经过时（聊天路径
 * 401 强刷、手工编辑、额度查询前续期都发生在锁外），拿旧快照改完再
 * `writeAccounts` 会把并发写入（新 token / 别的 meta 键）覆盖回去。
 * 这里整段放进同一个锁，`mutate` 拿到的永远是**最新**账号记录。
 *
 * `mutate` 返回 `false` 表示放弃写入（校验失败但不抛错等场景）；返回其它值
 * （含 undefined）照常落盘。`mutate` 内抛错时锁释放、错误原样上抛、不落盘。
 *
 * @param {string} accountId
 * @param {(account: object) => unknown | Promise<unknown>} mutate
 * @returns {Promise<boolean>} 是否真的写入了（账号不存在 / 入参为空 → false）
 */
export async function updateAccountLocked(accountId, mutate) {
  const id = String(accountId || "").trim();
  if (!id || typeof mutate !== "function") return false;
  return withLock("accounts.json", async () => {
    const latest = await readAccounts();
    const target = latest.find((a) => a.id === id);
    if (!target) return false;
    if ((await mutate(target)) === false) return false;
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
  return updateAccountLocked(id, (target) => {
    let payload = refreshed;
    if (keepExpiry) {
      const expiresAt = Date.parse(String(target?.oauth?.expiresAt || ""));
      const remaining = Number.isFinite(expiresAt) ? Math.floor((expiresAt - Date.now()) / 1000) : 0;
      payload = { ...refreshed, expiresIn: remaining > 0 ? Math.max(60, remaining) : 0 };
    }
    applyRefreshResult(target, payload);
  });
}

/**
 * 把一批维护补丁合并进「最新读到的账号列表」（纯函数，便于测试）。
 *
 * 只动本轮触碰账号的 oauth / meta / status / lastRefreshError；其余账号（含
 * 循环运行期间被并发写入的新 oauth、lastTasks）原样保留，防止旧快照整体回写
 * 把并发更新冲掉。账号若在循环期间被删除，自然跳过。
 *
 * `oauthExpiresAt`：**只改到期时刻、不动 token**（本地估算到期的顺延用，见
 * account-maintenance.js::slideEstimatedExpiry）。整份 `oauth` 补丁会拿旧快照
 * 覆盖并发轮换出来的新密文，而这里只覆盖那一个明文字段。
 *
 * ── 为什么补丁字段叫 metaPatch 而不是 meta ─────────────────────
 * 旧版调用方把**轮初的整份 account.meta 快照**放进补丁，这里再
 * `{...fresh.meta, ...patch.meta}` —— 等于用轮初快照把循环期间别的写入
 * （额度刷新写的 quotaExpiry、冷却 cooldownUntil、任务时间戳）覆盖回旧值。
 * 现在补丁只带**本次续期返回的键**（metaPatch），合并方向是「最新盘上 meta
 * + 本轮新增键」，并发写入的其它键不会被冲掉。
 *
 * @param {object[]} latestAccounts
 * @param {Map<string, { oauth?: object, metaPatch?: object, status?: string,
 *   lastRefreshError?: object, clearRefreshError?: boolean }>} patches
 * @returns {object[]} latestAccounts
 */
export function applyMaintenancePatches(latestAccounts, patches) {
  for (const fresh of latestAccounts) {
    const patch = patches.get(fresh.id);
    if (!patch) continue;
    if (patch.oauth) fresh.oauth = patch.oauth;
    // 只改到期时刻（本地估算顺延）：保留最新记录里的 token 密文，别的字段不动。
    if (patch.oauthExpiresAt) {
      fresh.oauth = { ...(fresh.oauth || {}), expiresAt: String(patch.oauthExpiresAt) };
    }
    // meta 只合入本次续期返回的键（CodeArts/Accio 的凭据块在 metaPatch 里；
    // 漏了它 oauth 是新的、meta 还是旧的，两条读取路径会分叉）。
    if (patch.metaPatch && typeof patch.metaPatch === "object") {
      fresh.meta = { ...(fresh.meta || {}), ...patch.metaPatch };
    }
    if (patch.status) fresh.status = patch.status;
    if (patch.lastRefreshError) {
      fresh.lastRefreshError = patch.lastRefreshError;
    } else if (patch.clearRefreshError) {
      delete fresh.lastRefreshError;
    }
  }
  return latestAccounts;
}

/**
 * 锁内把一批维护补丁落盘：重读 → 合并 → 原子写。
 *
 * 维护任务不再在锁外 read → applyMaintenancePatches → writeAccounts：那三步
 * 之间锁是放开的，并发写会把补丁覆盖掉（与上面 updateAccountLocked 同一类问题）。
 *
 * @param {Map<string, object>} patches
 * @returns {Promise<boolean>} 是否真的写入了（空补丁 / 非 Map → false）
 */
export async function commitAccountPatches(patches) {
  if (!(patches instanceof Map) || patches.size === 0) return false;
  return withLock("accounts.json", async () => {
    const latest = await readAccounts();
    applyMaintenancePatches(latest, patches);
    await writeJsonAtomic(ACCOUNTS_FILE(), { version: STORAGE_VERSION, accounts: latest });
    return true;
  });
}

/**
 * 解析绝对到期时刻（毫秒）。认三种形态：数字毫秒、数字秒（< 1e11 当秒）、
 * 以及 ISO / 上游日期字符串。解析不出返回 NaN。
 *
 * 为什么秒/毫秒要按量级判：本仓与上游在两种单位之间漂过（CPA auth 文件与手工
 * 粘贴是秒 `1791009732`，LobsterAI / Trae 刷新响应是毫秒 `1791009732000`），
 * 1e11 秒 ≈ 公元 5138 年，真毫秒值不可能小于它，所以这是可靠分界
 * （参考实现 credentials.rs::expires_at_ms 同一判据）。
 */
function absoluteExpiryMs(value) {
  if (value == null || value === "") return NaN;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return NaN;
    return value < 100_000_000_000 ? value * 1000 : value;
  }
  const text = String(value).trim();
  if (!text) return NaN;
  // 纯数字字符串：上面的量级规则同样适用（Date.parse 对纯数字串只认毫秒）
  if (/^\d+(?:\.\d+)?$/.test(text)) return absoluteExpiryMs(Number(text));
  const parsed = Date.parse(text.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * 明文 token → 加密 oauth 字段（落盘形态）。
 *
 * ── expiresAt 与 expiresIn 并存时取**更早**的那个（R2）────────────
 * 上游有些渠道只回绝对时刻（LobsterAI 登录/续期回 `expiresAt`，字符串或毫秒）；
 * 旧实现只认 `expiresIn`，那个绝对时刻被静默丢弃 → 账号按缺省 86400 落库，
 * 每轮维护都会命中（审计 F18）。现在两条来源都在这里统一折算成绝对时刻，
 * 取更早的一个：谁先到期谁决定「这账号还能不能干活」，与
 * account-maintenance.js::effectiveExpiryMs 的口径一致。
 * 两者都没有才用缺省（仍保持 86400，与历史行为相同）。
 */
export function sealOAuth(key, { accessToken, refreshToken, expiresIn, expiresAt }) {
  const now = Date.now();
  // 候选到期时刻：只收「真的算得出来」的，最后取最早；一个都没有才用缺省 86400。
  // · expiresIn 缺失 / 0 / NaN → 不算给了（与历史 `expiresIn || 86400` 同口径）；
  //   负数保留（测试与内部调用用负 expiresIn 表示「已过期」）。
  // · expiresAt 是绝对时刻（字符串或毫秒；秒级数字按量级归一），解析不出不算给了。
  // 两者并存取更早（与 account-maintenance.js::effectiveExpiryMs 同一口径：谁先
  // 到期谁决定「这账号还能不能干活」）。
  const candidates = [];
  const fromExpiresIn = Number(expiresIn);
  if (Number.isFinite(fromExpiresIn) && fromExpiresIn !== 0) {
    candidates.push(now + fromExpiresIn * 1000);
  }
  const absolute = absoluteExpiryMs(expiresAt);
  if (Number.isFinite(absolute)) candidates.push(absolute);
  const effectiveMs = candidates.length ? Math.min(...candidates) : now + 86400 * 1000;
  return {
    accessToken: encryptField(key, accessToken),
    refreshToken: refreshToken ? encryptField(key, refreshToken) : null,
    expiresAt: new Date(effectiveMs).toISOString(),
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
  // ★ 2026-12-04：只带 metaPatch 的结果不许动 oauth。
  //
  // StepCode 的「续期」刷的是 meta.oasis 里的账号会话（额度/活动 RPC 用），
  // 模型 api_key 永不过期、不可刷新 —— 它在 oauth.accessToken 里必须原样
  // 不动（连到期时刻也不许被重置）。没有凭据字段时若照常 sealOAuth，会把
  // undefined 封成字符串写进去，模型 key 直接坏掉。
  // 判据与 accounts-service.js::applyRefreshedToken 同款：有 token 才写 oauth。
  // 其它渠道的续期结果都带 accessToken，命中不到这个分支，行为不变。
  if (refreshed.accessToken || refreshed.refreshToken) {
    account.oauth = sealOAuth(keyringKey(), refreshed);
  }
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
