import { readRelays, removeRelay, upsertRelay } from "../store/relays-store.js";
import { probeRelay } from "../relays/probe.js";
import { tokenTail } from "../util/token.js";
import { relayId } from "../util/id.js";
import { checkOutboundUrl } from "../net/safe-fetch.js";

/**
 * relay add / list / test / remove（设计 §3.4）。
 * lastTest 输出与存储/API 同一三态（无推导层——硬约束 20）。
 */

const STATUS_TEXT = {
  healthy: "健康",
  misconfigured: "配置异常",
  unreachable: "不可达",
};

/** relay add --url <url> [--token <token>] [--name <name>] */
export async function runRelayAdd(args, { stdout, stderr }) {
  let url = "";
  let token = "";
  let name = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--url" && args[i + 1]) url = args[++i];
    else if (args[i] === "--token" && args[i + 1]) token = args[++i];
    else if (args[i] === "--name" && args[i + 1]) name = args[++i];
  }
  if (!url) {
    stderr("用法：relay add --url <url> [--token <token>] [--name <name>]");
    return 2;
  }
  const check = checkOutboundUrl(url);
  if (!check.ok) {
    stderr(`中继 URL 不合法：${check.reason}`);
    return 2;
  }
  const effectiveName = (name || `relay-${Date.now().toString(36)}`).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(effectiveName)) {
    stderr("name 须匹配 [a-z0-9][a-z0-9-]{0,59}");
    return 2;
  }
  const record = {
    id: relayId(),
    name: effectiveName,
    type: "custom",
    url: url.replace(/\/+$/, ""),
    token: token || null,
    platformRef: null,
    createdAt: new Date().toISOString(),
    enabled: true,
    mock: false,
    ip: null,
    interface: null,
    ips: [],
    vps: null,
    lastTest: null,
  };
  await upsertRelay(record);
  stdout(`已添加自定义中继：${record.id}  ${record.name}  ${record.url}`);
  return 0;
}

export async function runRelayList(_args, { stdout }) {
  let relays = [];
  try {
    relays = await readRelays();
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (relays.length === 0) {
    stdout("暂无中继记录。用 relay deploy <platform> 创建。");
    return 0;
  }
  for (const r of relays) {
    const created = r.createdAt ? r.createdAt.slice(0, 16).replace("T", " ") : "-";
    const last = r.lastTest
      ? `${STATUS_TEXT[r.lastTest.status] || r.lastTest.status}（HTTP ${r.lastTest.httpStatus ?? "-"}，${r.lastTest.testedAt?.slice(0, 16).replace("T", " ") || "-"}）`
      : "从未测试";
    const bits = [
      r.mock ? " [演示]" : "",
      r.enabled ? "" : " [已停用]",
    ];
    stdout(`${r.id}  ${r.name}  ${r.type}  ${r.url}${bits.join("")}`);
    stdout(`    创建：${created}  上次测试：${last}  token 尾号：${tokenTail(r.token) || "-"}`);
  }
  return 0;
}

export async function runRelayTest(args, { stdout, stderr }) {
  const id = args[0];
  if (!id) {
    stderr("用法：relay test <id>");
    return 2;
  }
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === id);
  if (!relay) {
    stderr(`未找到中继：${id}`);
    return 2;
  }
  stdout(`正在经中继探测白名单目标 …`);
  const result = await probeRelay(relay);
  stdout(`${STATUS_TEXT[result.status] || result.status}（HTTP ${result.httpStatus ?? "-"}，${result.elapsedMs}ms）`);
  return result.status === "healthy" ? 0 : 1;
}

export async function runRelayRemove(args, { stdout, stderr }) {
  let id = null;
  let purge = false;
  let purgeProject = false;
  const flags = [];
  for (const arg of args) {
    if (arg === "--purge") purge = true;
    else if (arg === "--purge-project") purgeProject = true;
    else flags.push(arg);
  }
  id = flags[0];
  if (!id) {
    stderr("用法：relay remove <id> [--purge]");
    return 2;
  }
  const removed = await removeRelay(id);
  if (!removed) {
    stderr(`未找到中继：${id}`);
    return 2;
  }
  stdout(`已删除本地记录：${id}`);
  if (purge) {
    stdout("提示：--purge 远端清理需要平台凭证，请提供相应环境变量后使用各平台 API；或直接在平台控制台删除。");
  }
  return 0;
}
