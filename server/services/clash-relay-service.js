import { logInfo, logWarn } from "../../gateway/logbuf.js";
import { directFetch } from "../../net/direct-fetch.js";
import { parseClashProxies, describeNode } from "../../net/clash-subscription.js";
import {
  applySubscription,
  buildMihomoConfig,
  readAppliedNodes,
  mihomoRunning,
  stopManagedMihomo,
  PORT_BASE,
  mihomoBinary,
} from "../../net/mihomo-manager.js";
import { readClashStore, updateSubscription } from "../../store/clash-store.js";
import { readRelays, upsertRelay, removeRelay } from "../../store/relays-store.js";
import { relayId } from "../../util/id.js";

/**
 * Clash 订阅 → 中继 的编排层。
 *
 * 一次「更新订阅」做四件事：
 *   1. 拉取订阅（带 UA，很多订阅站按 UA 决定返回格式）
 *   2. 解析 proxies（失败要能说清是「拉不到」还是「格式不对」）
 *   3. 交给 mihomo 托管（每节点一个 SOCKS listener）
 *   4. 把 listener 同步成网关的 socks 中继（名字带 clash- 前缀，便于识别来源）
 *
 * ── 幂等与「不误删」────────────────────────────────────────
 * 中继按**名字**认领：`clash-<slug>`。更新时：
 *   · 该有的没有 → 新建
 *   · 已有的不在新订阅里 → 只删除**我们创建的**（name 前缀 clash-），
 *     用户手工建的 socks 中继一律不动
 * 这样订阅换了节点不会把用户自己的中继一起清掉。
 */

/** 我们创建的中继名前缀（用于识别归属，避免误删用户自建中继）。 */
export const RELAY_NAME_PREFIX = "clash-";

const FETCH_TIMEOUT_MS = 30_000;
/** 订阅响应上限，防止误配到大文件把内存吃光。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** 拉取订阅原文。 */
export async function fetchSubscriptionText(sub) {
  const res = await directFetch(sub.url, {
    method: "GET",
    headers: {
      "User-Agent": sub.userAgent || "clash.meta",
      Accept: "text/yaml,application/yaml,text/plain,*/*",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`订阅拉取失败（HTTP ${res.status}）：${text.slice(0, 160)}`);
  }
  if (text.length > MAX_BODY_BYTES) {
    throw new Error(`订阅响应过大（${text.length} 字节，上限 ${MAX_BODY_BYTES}）`);
  }
  // 部分订阅站对非 Clash UA 返回 base64 的 vmess 列表 —— 明确报错，别静默当成功
  if (!/^\s*(proxies:|port:|mixed-port:|socks-port:)/m.test(text)) {
    const hint = /^[A-Za-z0-9+/=\s]+$/.test(text.slice(0, 200)) ? "（疑似 base64，请把 UA 改成 clash.meta）" : "";
    throw new Error(`订阅内容不是 Clash YAML 格式${hint}`);
  }
  return text;
}

/**
 * 收集所有节点：启用的订阅 + 手动节点。
 * @returns {{ nodes: Array<object>, sources: Array<{kind,id,name,nodeCount,error}> }}
 */
export async function collectNodes(store) {
  const nodes = [];
  const sources = [];

  for (const sub of store.subscriptions) {
    if (sub.enabled === false) {
      sources.push({ kind: "subscription", id: sub.id, name: sub.name, nodeCount: 0, error: "已停用" });
      continue;
    }
    try {
      const text = await fetchSubscriptionText(sub);
      const { proxies, warnings } = parseClashProxies(text);
      nodes.push(...proxies);
      sources.push({
        kind: "subscription",
        id: sub.id,
        name: sub.name,
        nodeCount: proxies.length,
        error: null,
        warnings,
      });
    } catch (err) {
      const message = err?.message || String(err);
      sources.push({ kind: "subscription", id: sub.id, name: sub.name, nodeCount: 0, error: message });
      logWarn("relay", `订阅「${sub.name}」拉取/解析失败：${message}`);
    }
  }

  for (const entry of store.manualNodes) {
    nodes.push(entry.node);
    sources.push({ kind: "manual", id: entry.id, name: entry.name, nodeCount: 1, error: null });
  }

  return { nodes, sources };
}

/**
 * 把 mihomo 的 listener 同步成网关 socks 中继。
 *
 * @param {Array<{slug,node,port,relayName}>} assignments
 * @returns {{ created: string[], updated: string[], removed: string[] }}
 */
export async function syncRelays(assignments) {
  const existing = await readRelays();
  const wanted = new Map();
  for (const a of assignments) {
    wanted.set(a.relayName, {
      name: a.relayName,
      url: `socks5h://127.0.0.1:${a.port}`,
      nodeName: a.node.name,
    });
  }

  const created = [];
  const updated = [];
  const removed = [];

  // 1) 增/改：按名字认领
  for (const [name, spec] of wanted) {
    const current = existing.find((r) => r.name === name);
    if (!current) {
      await upsertRelay({
        id: relayId(),
        name: spec.name,
        type: "socks",
        url: spec.url,
        token: null,
        platformRef: { kind: "clash-subscription", nodeName: spec.nodeName },
        createdAt: new Date().toISOString(),
        enabled: true,
        mock: false,
        ip: null,
        interface: null,
        ips: [],
        vps: null,
        lastTest: null,
      });
      created.push(name);
    } else if (current.url !== spec.url || current.type !== "socks") {
      // 端口可能因为节点顺序变化而变 —— 必须跟着更新，否则指向错误出口
      await upsertRelay({ ...current, type: "socks", url: spec.url, platformRef: { kind: "clash-subscription", nodeName: spec.nodeName } });
      updated.push(name);
    }
  }

  // 2) 删：只删我们创建的、且这次不再存在的
  for (const r of existing) {
    if (!String(r.name).startsWith(RELAY_NAME_PREFIX)) continue;
    if (wanted.has(r.name)) continue;
    await removeRelay(r.id);
    removed.push(r.name);
  }

  return { created, updated, removed };
}

/**
 * 完整刷新：拉订阅 → 起 mihomo → 同步中继。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.restartMihomo] 是否重启 mihomo（false 只重写配置）
 */
export async function refreshClashRelays({ restartMihomo = true } = {}) {
  const store = await readClashStore();
  const { nodes, sources } = await collectNodes(store);

  if (nodes.length === 0) {
    const reasons = sources.filter((s) => s.error).map((s) => `${s.name}：${s.error}`);
    const error = reasons.length ? reasons.join("；") : "没有可用的订阅或手动节点";
    // 没有节点就停掉 mihomo 并清掉我们创建的中继，避免留下指向死端口的条目
    await stopManagedMihomo();
    const cleaned = await syncRelays([]);
    return { ok: false, error, sources, assignments: [], relays: cleaned, mihomo: null };
  }

  const applied = await applySubscription(nodes, { restart: restartMihomo });
  const relays = applied.started || applied.assignments.length
    ? await syncRelays(applied.assignments)
    : { created: [], updated: [], removed: [] };

  // 记录每个订阅最近一次拉取结果（面板展示「上次更新」与失败原因）
  for (const src of sources) {
    if (src.kind !== "subscription") continue;
    await updateSubscription(src.id, {
      lastFetch: {
        status: src.error ? "failed" : "ok",
        httpStatus: null,
        nodeCount: src.nodeCount,
        error: src.error || null,
        at: new Date().toISOString(),
      },
    }).catch(() => {});
  }

  const pid = await mihomoRunning();
  const result = {
    ok: applied.started && !applied.error,
    error: applied.error || null,
    sources,
    assignments: applied.assignments.map((a) => ({
      relayName: a.relayName,
      port: a.port,
      node: describeNode(a.node),
    })),
    relays,
    mihomo: { pid: pid || null, started: applied.started, binary: mihomoBinary(), portBase: PORT_BASE },
  };
  if (result.ok) {
    logInfo("relay", `Clash 中继已刷新：${result.assignments.length} 个节点，新增 ${relays.created.length} / 更新 ${relays.updated.length} / 移除 ${relays.removed.length}`);
  }
  return result;
}

/** 当前状态（不起任何东西，只读）。 */
export async function clashStatus() {
  const store = await readClashStore();
  const relays = await readRelays();
  const clashRelays = relays.filter((r) => String(r.name).startsWith(RELAY_NAME_PREFIX));
  const applied = await readAppliedNodes();
  const pid = await mihomoRunning();
  const { assignments } = buildMihomoConfig(applied || []);
  return {
    subscriptions: store.subscriptions.map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      userAgent: s.userAgent,
      enabled: s.enabled,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      lastFetch: s.lastFetch,
    })),
    manualNodes: store.manualNodes.map((n) => ({ id: n.id, name: n.name, node: n.node, createdAt: n.createdAt })),
    relays: clashRelays.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      enabled: r.enabled !== false,
      lastTest: r.lastTest || null,
      nodeName: r.platformRef?.nodeName || null,
    })),
    mihomo: {
      running: Boolean(pid),
      pid: pid || null,
      binary: mihomoBinary(),
      portBase: PORT_BASE,
      appliedCount: (applied || []).length,
      ports: assignments.map((a) => ({ name: a.relayName, port: a.port })),
    },
  };
}
