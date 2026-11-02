import {
  addSubscription,
  updateSubscription,
  removeSubscription,
  addManualNode,
  removeManualNode,
  readClashStore,
  subscriptionForApi,
  manualNodeForApi,
} from "../../store/clash-store.js";
import {
  refreshClashRelays,
  clashStatus,
  RELAY_NAME_PREFIX,
} from "../services/clash-relay-service.js";
import { parseClashProxies, wrapSingleNodeYaml } from "../../net/clash-subscription.js";

/** 统一错误形（与本目录其它 api 模块同款：各自定义，不跨文件引）。 */
function err(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}

/**
 * Clash 订阅 & 手动节点 API。
 *
 * 设计取舍：**订阅增删改不自动刷新**。用户常连续改几条（改 UA、换 URL），
 * 每条都触发一次「拉订阅 + 重启 mihomo + 同步中继」会互相打架。所以：
 *   · 增删改只落存储
 *   · 由用户点「更新订阅」（POST /api/relays/clash/refresh）统一应用
 * 唯一例外是新增订阅时**顺带拉一次**做校验（只看能不能解析，不改运行态），
 * 免得用户配了个错 URL 却看不出来。
 */

/** GET /api/relays/clash —— 订阅、手动节点、中继与 mihomo 状态 */
export async function statusHandler() {
  return { ok: true, data: await clashStatus() };
}

/** POST /api/relays/clash/subscriptions { name, url, userAgent } */
export async function addSubscriptionHandler(body) {
  const url = String(body?.url || "").trim();
  if (!url) return err(422, "validation_failed", "订阅 URL 必填");
  if (!/^https?:\/\//i.test(url)) return err(422, "validation_failed", "订阅 URL 必须以 http(s):// 开头");
  try {
    const record = await addSubscription({
      name: String(body?.name || "").trim() || "Clash 订阅",
      url,
      userAgent: body?.userAgent,
    });
    return { status: 201, body: { ok: true, data: { subscription: subscriptionForApi(record) } } };
  } catch (e) {
    return err(422, "validation_failed", e.message || "添加订阅失败");
  }
}

/** PUT /api/relays/clash/subscriptions/:id */
export async function updateSubscriptionHandler(params, _ctx, body) {
  const id = String(params?.id || "");
  const record = await updateSubscription(id, body || {});
  if (!record) return err(404, "not_found", "订阅不存在");
  return { ok: true, data: { subscription: subscriptionForApi(record) } };
}

/** DELETE /api/relays/clash/subscriptions/:id */
export async function removeSubscriptionHandler(params) {
  const id = String(params?.id || "");
  const ok = await removeSubscription(id);
  if (!ok) return err(404, "not_found", "订阅不存在");
  return { status: 204, body: null };
}

/**
 * POST /api/relays/clash/nodes { name, node } 或 { name, yaml }
 *
 * 支持两种输入：结构化 node 对象，或一段 Clash YAML 片段（用户从订阅里抠一条）。
 * 后者对用户更友好——直接粘贴 `- name: xxx\n  type: vless\n  ...` 即可。
 */
export async function addNodeHandler(body) {
  const name = String(body?.name || "").trim();
  let node = body?.node && typeof body.node === "object" ? body.node : null;

  if (!node && typeof body?.yaml === "string") {
    // 把用户粘贴的片段正规化后交给同一套解析器（缩进细节见 wrapSingleNodeYaml）
    const wrapped = wrapSingleNodeYaml(body.yaml);
    if (!wrapped) return err(422, "validation_failed", "YAML 片段为空");
    const { proxies, warnings } = parseClashProxies(wrapped);
    if (proxies.length !== 1) {
      return err(
        422,
        "validation_failed",
        `YAML 片段应恰好包含 1 个节点，实际解析到 ${proxies.length} 个${warnings.length ? `（${warnings[0]}）` : ""}`
      );
    }
    node = proxies[0];
  }

  if (!node) return err(422, "validation_failed", "需要 node 对象或 yaml 片段");
  if (!node.type || !node.server) return err(422, "validation_failed", "节点缺少 type / server");

  try {
    const record = await addManualNode({ name: name || node.name || node.server, node });
    return { status: 201, body: { ok: true, data: { node: manualNodeForApi(record) } } };
  } catch (e) {
    return err(422, "validation_failed", e.message || "添加节点失败");
  }
}

/** DELETE /api/relays/clash/nodes/:id */
export async function removeNodeHandler(params) {
  const id = String(params?.id || "");
  const ok = await removeManualNode(id);
  if (!ok) return err(404, "not_found", "节点不存在");
  return { status: 204, body: null };
}

/**
 * POST /api/relays/clash/refresh —— 手动更新订阅（拉取 → 起 mihomo → 同步中继）
 *
 * 这是「可以手动更新订阅」的入口，也是唯一会改动运行态的接口。
 */
export async function refreshHandler(body) {
  const restart = body?.restartMihomo === undefined ? true : Boolean(body.restartMihomo);
  try {
    const result = await refreshClashRelays({ restartMihomo: restart });
    if (!result.ok) {
      // 不算服务器错误：订阅站点挂掉/格式不对是可预期的，把原因原样带回
      return { body: { ok: false, error: { code: "clash_refresh_failed", message: result.error }, data: result } };
    }
    return { ok: true, data: result };
  } catch (e) {
    return {
      status: 502,
      body: { ok: false, error: { code: "clash_refresh_failed", message: e.message || String(e) } },
    };
  }
}

/** GET /api/relays/clash/preview —— 只看订阅里有哪些节点（不落地、不启进程） */
export async function previewHandler() {
  const store = await readClashStore();
  const enabled = store.subscriptions.filter((s) => s.enabled !== false);
  if (enabled.length === 0) {
    return { ok: true, data: { subscriptions: [], totalNodes: 0, autoRelayPrefix: RELAY_NAME_PREFIX } };
  }
  const { collectNodes } = await import("../services/clash-relay-service.js");
  const { nodes, sources } = await collectNodes(store);
  return {
    ok: true,
    data: {
      totalNodes: nodes.length,
      sources,
      nodes: nodes.map((n) => ({ name: n.name, type: n.type, server: n.server, port: n.port })),
      autoRelayPrefix: RELAY_NAME_PREFIX,
    },
  };
}
