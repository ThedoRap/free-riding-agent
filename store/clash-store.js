import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock, StoreCorruptError } from "./fs-common.js";

/**
 * Clash 订阅与手动节点持久化（clash-subscriptions.json）。
 *
 * ── 为什么单独一份文件，而不是塞进 relays.json ────────────────
 * 订阅是**来源**，中继是**产物**：一次订阅更新会批量增删多条中继。把来源和产物
 * 混在一份文件里，会让「重命名一个中继」这种小操作也要重写整份订阅，且删除
 * 中继时无法区分「用户不想要这个节点」还是「订阅里没这个节点了」。
 * 分开存之后，中继可以随时重建，订阅原文永远可追溯。
 *
 * 存储结构：
 * {
 *   version: 1,
 *   subscriptions: [{ id, name, url, userAgent, enabled, createdAt, updatedAt,
 *                     lastFetch: { status, httpStatus, nodeCount, error, at } }],
 *   manualNodes:    [{ id, name, node, createdAt }]   // 用户手动粘的单个节点（YAML 片段或对象）
 * }
 */

export const CLASH_FILE = () => join(gatewayDir(), "clash-subscriptions.json");
const STORAGE_VERSION = 1;

/** 订阅默认 UA：很多订阅站按 UA 决定返回 Clash 还是 base64 格式。 */
export const DEFAULT_USER_AGENT = "clash.meta";

export function normalizeSubscription(raw) {
  if (!raw || typeof raw !== "object") return null;
  const url = String(raw.url || "").trim();
  if (!url) return null;
  const lastFetch = raw.lastFetch && typeof raw.lastFetch === "object" ? {
    status: String(raw.lastFetch.status || "unknown"),
    httpStatus: Number(raw.lastFetch.httpStatus) || null,
    nodeCount: Number(raw.lastFetch.nodeCount) || 0,
    error: raw.lastFetch.error ? String(raw.lastFetch.error).slice(0, 300) : null,
    at: raw.lastFetch.at || null,
  } : null;
  return {
    id: String(raw.id || `sub-${randomBytes(5).toString("hex")}`),
    name: String(raw.name || "订阅").slice(0, 64),
    url,
    userAgent: String(raw.userAgent || DEFAULT_USER_AGENT).slice(0, 120),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
    lastFetch,
  };
}

export function normalizeManualNode(raw) {
  if (!raw || typeof raw !== "object") return null;
  const node = raw.node && typeof raw.node === "object" ? raw.node : null;
  if (!node || !node.type || !node.server) return null;
  return {
    id: String(raw.id || `node-${randomBytes(5).toString("hex")}`),
    name: String(raw.name || node.name || node.server).slice(0, 64),
    node,
    createdAt: raw.createdAt || null,
  };
}

export async function readClashStore() {
  const filePath = CLASH_FILE();
  const data = await readJsonStrict(filePath);
  if (data == null) return { version: STORAGE_VERSION, subscriptions: [], manualNodes: [] };
  if (typeof data !== "object" || !Array.isArray(data.subscriptions)) {
    throw new StoreCorruptError(filePath);
  }
  return {
    version: STORAGE_VERSION,
    subscriptions: data.subscriptions.map(normalizeSubscription).filter(Boolean),
    manualNodes: Array.isArray(data.manualNodes) ? data.manualNodes.map(normalizeManualNode).filter(Boolean) : [],
  };
}

async function writeStore(store) {
  await withLock("clash-subscriptions.json", async () => {
    await writeJsonAtomic(CLASH_FILE(), {
      version: STORAGE_VERSION,
      subscriptions: store.subscriptions,
      manualNodes: store.manualNodes,
    });
  });
}

export async function addSubscription({ name, url, userAgent }) {
  const store = await readClashStore();
  const record = normalizeSubscription({
    name,
    url,
    userAgent,
    createdAt: new Date().toISOString(),
  });
  if (!record) throw new Error("订阅 URL 不能为空");
  store.subscriptions.push(record);
  await writeStore(store);
  return record;
}

export async function updateSubscription(id, patch = {}) {
  const store = await readClashStore();
  const sub = store.subscriptions.find((s) => s.id === id);
  if (!sub) return null;
  if (patch.name !== undefined) sub.name = String(patch.name).slice(0, 64);
  if (patch.url !== undefined) sub.url = String(patch.url).trim();
  if (patch.userAgent !== undefined) sub.userAgent = String(patch.userAgent).slice(0, 120);
  if (patch.enabled !== undefined) sub.enabled = Boolean(patch.enabled);
  if (patch.lastFetch !== undefined) sub.lastFetch = patch.lastFetch;
  sub.updatedAt = new Date().toISOString();
  await writeStore(store);
  return sub;
}

export async function removeSubscription(id) {
  const store = await readClashStore();
  const before = store.subscriptions.length;
  store.subscriptions = store.subscriptions.filter((s) => s.id !== id);
  if (store.subscriptions.length === before) return false;
  await writeStore(store);
  return true;
}

export async function addManualNode({ name, node }) {
  const store = await readClashStore();
  const record = normalizeManualNode({ name, node, createdAt: new Date().toISOString() });
  if (!record) throw new Error("节点缺少 type/server 字段");
  store.manualNodes.push(record);
  await writeStore(store);
  return record;
}

export async function removeManualNode(id) {
  const store = await readClashStore();
  const before = store.manualNodes.length;
  store.manualNodes = store.manualNodes.filter((n) => n.id !== id);
  if (store.manualNodes.length === before) return false;
  await writeStore(store);
  return true;
}

/** 对外形态（URL 里的 token 等敏感查询串保留 —— 用户自己配置的，需可回显编辑）。 */
export function subscriptionForApi(sub) {
  return {
    id: sub.id,
    name: sub.name,
    url: sub.url,
    userAgent: sub.userAgent,
    enabled: sub.enabled,
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
    lastFetch: sub.lastFetch,
  };
}

export function manualNodeForApi(entry) {
  return {
    id: entry.id,
    name: entry.name,
    // 节点对象原样返回（面板需要展示/编辑）；uuid/password 属用户自有配置
    node: entry.node,
    createdAt: entry.createdAt,
  };
}
