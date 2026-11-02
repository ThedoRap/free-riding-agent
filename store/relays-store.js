import { join } from "node:path";
import {
  gatewayDir,
  readJsonStrict,
  writeJsonAtomic,
  withLock,
  StoreCorruptError,
} from "./fs-common.js";

/**
 * relays.json 存取（设计 §6.2）。
 *
 * 记录结构（与 /api/relays 响应同构——硬约束 20 存储/API 同构纪律）：
 * { id, name, type, url, token, platformRef, createdAt, enabled, mock,
 *   lastTest: { status:"healthy|misconfigured|unreachable", httpStatus, elapsedMs, testedAt } | null }
 *
 * 兼容规则（读取函数内联，不递增 version）：
 * - enabled 缺失 → true；mock 缺失 → false；lastTest 旧形（{ok,status}）→ 归一为 null 并在下次写盘时落成三态形。
 */

export const RELAYS_FILE = () => join(gatewayDir(), "relays.json");
const STORAGE_VERSION = 1;

/** 归一化单条记录（读取时兜底缺省字段） */
export function normalizeRelay(raw) {
  if (!raw || typeof raw !== "object") return null;
  let lastTest = null;
  if (raw.lastTest && typeof raw.lastTest === "object" && typeof raw.lastTest.status === "string") {
    lastTest = {
      status: raw.lastTest.status,
      httpStatus: typeof raw.lastTest.httpStatus === "number" ? raw.lastTest.httpStatus : null,
      elapsedMs: typeof raw.lastTest.elapsedMs === "number" ? raw.lastTest.elapsedMs : null,
      testedAt: raw.lastTest.testedAt || null,
    };
  }
  return {
    id: String(raw.id),
    name: String(raw.name),
    type: String(raw.type),
    url: String(raw.url),
    token: raw.token == null ? null : String(raw.token),
    platformRef: raw.platformRef && typeof raw.platformRef === "object" ? raw.platformRef : null,
    createdAt: raw.createdAt || null,
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    mock: raw.mock === undefined ? false : Boolean(raw.mock),
    // VPS / 出口 IP 相关（自定义中继可选）
    ip: raw.ip == null ? null : String(raw.ip),
    interface: raw.interface == null ? null : String(raw.interface),
    ips: Array.isArray(raw.ips) ? raw.ips.map(String) : [],
    vps: raw.vps && typeof raw.vps === "object" ? raw.vps : null,
    lastTest,
  };
}

export async function readRelays() {
  const filePath = RELAYS_FILE();
  const data = await readJsonStrict(filePath);
  if (data == null) return [];
  if (typeof data !== "object" || !Array.isArray(data.relays)) {
    throw new StoreCorruptError(filePath);
  }
  const version = typeof data.version === "number" ? data.version : 1;
  if (version > STORAGE_VERSION) {
    const err = new Error(`relays.json version ${version} 高于当前支持的版本 ${STORAGE_VERSION}，请升级 CLI`);
    err.code = "store_version_too_new";
    throw err;
  }
  return data.relays.map(normalizeRelay).filter(Boolean);
}

export async function writeRelays(relays) {
  await withLock("relays.json", async () => {
    await writeJsonAtomic(RELAYS_FILE(), { version: STORAGE_VERSION, relays });
  });
}

export async function getRelay(id) {
  const relays = await readRelays();
  return relays.find((r) => r.id === id) || null;
}

export async function upsertRelay(record) {
  const relays = await readRelays();
  const idx = relays.findIndex((r) => r.id === record.id);
  if (idx >= 0) relays[idx] = { ...relays[idx], ...record };
  else relays.push(record);
  await writeRelays(relays);
  return record;
}

/**
 * 局部更新中继的可编辑字段。
 *
 * 只允许改「标识类」字段（名称、URL、Token、备注）——`id` / `type` /
 * `platformRef` 是部署产物与身份，改了会让已建立的关联失效。
 * 返回更新后的记录；不存在返回 null。
 */
export async function updateRelay(id, patch) {
  const relays = await readRelays();
  const idx = relays.findIndex((r) => r.id === id);
  if (idx < 0) return null;
  const editable = ["name", "url", "token", "note"];
  const next = { ...relays[idx] };
  for (const key of editable) {
    if (patch[key] === undefined) continue;
    const value = patch[key] === null ? "" : String(patch[key]).trim();
    if (key === "name" && !value) continue; // 名称不允许清空
    next[key] = value;
  }
  next.updatedAt = new Date().toISOString();
  relays[idx] = next;
  await writeRelays(relays);
  return next;
}

export async function removeRelay(id) {
  const relays = await readRelays();
  const next = relays.filter((r) => r.id !== id);
  await writeRelays(next);
  return next.length !== relays.length;
}

/** 更新单个 relay 的 lastTest（probe 判定后直接落盘——写入点唯一，硬约束 20） */
export async function setLastTest(id, lastTest) {
  const relays = await readRelays();
  const idx = relays.findIndex((r) => r.id === id);
  if (idx < 0) return false;
  relays[idx] = { ...relays[idx], lastTest };
  await writeRelays(relays);
  return true;
}

/** 更新 enabled 位 */
export async function setEnabled(id, enabled) {
  const relays = await readRelays();
  const idx = relays.findIndex((r) => r.id === id);
  if (idx < 0) return false;
  relays[idx] = { ...relays[idx], enabled: Boolean(enabled) };
  await writeRelays(relays);
  return true;
}
