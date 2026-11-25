import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import {
  gatewayDir,
  readJsonStrict,
  writeJsonAtomic,
  withLock,
} from "../store/fs-common.js";

/**
 * config.json（设计 §6.5）：
 * { version, gatewayApiKeyHash, gatewayApiKeyHint, defaultRelayId, defaultProvider }
 * 明文 gatewayApiKey 不落盘——只存 sha256 哈希 + 尾号 hint。
 */

export const CONFIG_FILE = () => join(gatewayDir(), "config.json");
const STORAGE_VERSION = 1;

const DEFAULTS = {
  gatewayApiKeyHash: null,
  gatewayApiKeyHint: null,
  defaultRelayId: null,
  defaultProvider: "auto",
  groupOnly: false,
  rtkEnabled: true,
  // 输出侧节省器（提示词注入）：默认关闭，开启前行为与旧版一致
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  /**
   * ★ 拒绝检测 + 自动重试（2026-11-12，移植自 dsh-purge 的 refusal-retry）
   *
   * 默认 **开启**（2026-11-12 P4：由 false 改为 true）。
   *
   * ── 为什么现在默认开
   *   ① boost 段（rtk/purgeBoost.js）能兜住主要场景，但兜不住的漏网拒绝
   *      只能靠输出侧判据接住 —— 重试是最后一道防线，默认关着等于这道防线不存在。
   *   ② 代价已被三重约束卡住：最多重试 **1 次**；只对非流式聚合完的结果、
   *      或流式首字节写出前的缓冲期生效；只在判据判定为拒绝时触发。
   *      正常回答零额外请求、零额外延迟。
   *   ③ 与配置默认值相反的实现（「默认关但 boost 默认开」）会让用户以为已有兜底，
   *      实际两层都没开满，是更难排查的形态。
   *
   * ── 仍然存在的代价（需要时显式关掉）
   *   ① 首字延迟：流式路径要缓冲到 400 字符或 2000ms 才能判断；
   *   ② 配额：命中拒绝时多打一次上游请求（最多翻倍）。
   *   对成本敏感的用户可在面板关掉，落盘值为 false 即完全关闭。
   */
  purgeRetryOnRefusal: true,
  /**
   * ★ 强化段（boost）：一段独立于注入词的系统级框架（rtk/purgeBoost.js）。
   *
   * 默认 **开启**（与上游一致）。理由：它只在 Purge 命中（总开关开 + Key 在白名单）
   * 时才拼进 system，本身不改变任何未命中 Key 的行为；而它是效果的主要来源，
   * 老配置里没有这个字段时必须读成开，否则升级后等于没升级。
   */
  purgeBoost: true,
};

export function hashApiKey(key) {
  return createHash("sha256").update(String(key), "utf8").digest("hex");
}

export async function readConfig() {
  const data = await readJsonStrict(CONFIG_FILE());
  if (data == null) return { version: STORAGE_VERSION, ...DEFAULTS };
  return { ...DEFAULTS, ...data };
}

export async function writeConfig(config) {
  await withLock("config.json", async () => {
    await writeJsonAtomic(CONFIG_FILE(), { version: STORAGE_VERSION, ...config });
  });
}

/** 恒时比较两个同长摘要，避免逐字节短路造成时序侧信道。 */
function safeDigestEqual(a, b) {
  const da = createHash("sha256").update(String(a), "utf8").digest();
  const db = createHash("sha256").update(String(b), "utf8").digest();
  return timingSafeEqual(da, db);
}

/** 校验 GATEWAY_API_KEY：明文（env）或请求头值与哈希比对（恒时，防时序侧信道） */
export function verifyApiKey(candidate, config, envKey) {
  if (envKey) return safeDigestEqual(candidate, envKey);
  if (config.gatewayApiKeyHash) return safeDigestEqual(hashApiKey(candidate), config.gatewayApiKeyHash);
  return false;
}

export function apiKeyConfigured(config, envKey) {
  return Boolean(envKey || config.gatewayApiKeyHash);
}

/**
 * 数据面（`/v1/*`）鉴权是否启用。
 *
 * ★ 与 apiKeyConfigured 的口径**有意不同**，别合并：
 *   · apiKeyConfigured（上面那个）只管 `/api/*` 控制面守卫，只看 env key 与
 *     config.gatewayApiKeyHash；
 *   · 本条是 `/v1/*` 数据面的口径 —— http-server.js 的 hasKeys（gatewayDeps）
 *     是「env key 或 config 哈希或**任一启用的多 Key**」。用户在「API Keys」页
 *     建的 Key 属于后者。
 *   · 两个口径在守卫处的配合（2026-11-25 修正 fail-open）：handleApi 先用
 *     apiKeyConfigured 决定是否进 unconfiguredAccessGate；只有没配单一密钥时
 *     才把请求里出现的多 Key 认出来并 401（多 Key 不得进控制面）。
 *     因此把 apiKeyConfigured 改成含多 Key **也不行**：那会要求用多 Key 也能
 *     通过 guard 的 verifyApiKey 校验（verifyApiKey 只认单一密钥），结果是
 *     控制面反而更乱。多 Key 的拒绝必须留在 unconfiguredAccessGate 之前。
 *   · 本函数**只用于展示**：settings-service 用它回答「/v1/* 是否校验 Key」，
 *     不能被任何控制面守卫拿来判断放行 —— 那正是本次 fail-open 的成因。
 */
export function gatewayAuthEnabled(config, envKey) {
  return Boolean(
    envKey ||
    config?.gatewayApiKeyHash ||
    (Array.isArray(config?.apiKeys) && config.apiKeys.some((key) => key.enabled !== false)),
  );
}

/** 已启用的多 Key 数量（不含 env key，也不含 legacy 哈希 —— 那两者单独报）。 */
export function enabledApiKeyCount(config) {
  return Array.isArray(config?.apiKeys) ? config.apiKeys.filter((key) => key.enabled !== false).length : 0;
}
