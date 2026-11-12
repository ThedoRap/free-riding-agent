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
   * 默认 **关闭**。理由：它改变响应行为 ——
   *   ① 首字延迟 +200~500ms（要缓冲 400 字符才能判断是否拒绝）
   *   ② 配额翻倍（每次检测到拒绝都会重发一次上游请求）
   * 这两条都不能默认施加给所有用户。
   */
  purgeRetryOnRefusal: false,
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
