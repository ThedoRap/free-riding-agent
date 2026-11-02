import {
  listRelays,
  startDeployment,
  createCustomRelay,
  testRelay,
  setRelayEnabled,
  deleteRelay,
  relayForApi,
} from "../services/relay-service.js";
import { readRelays, upsertRelay, updateRelay } from "../../store/relays-store.js";
import { checkOutboundUrl } from "../../net/safe-fetch.js";
import { installVpsRelay, addVpsIp, removeVpsIp } from "../../deploy/vps.js";
import { relayId } from "../../util/id.js";

/** GET /api/relays */
export async function listHandler() {
  return { ok: true, data: { relays: await listRelays() } };
}

/**
 * PUT /api/relays/:id —— 编辑中继的名称 / URL / Token / 备注。
 *
 * 只允许改标识类字段；`id` / `type` / `platformRef` 是部署产物与身份，
 * 改了会让已建立的账号绑定失效。
 */
export async function updateHandler(params, body) {
  const id = String(params?.id || "").trim();
  if (!id) return err(422, "validation_failed", "缺少中继 id");
  const patch = {};
  if (body?.name !== undefined) {
    const name = String(body.name || "").trim();
    if (!name) return err(422, "validation_failed", "名称不能为空");
    if (name.length > 60) return err(422, "validation_failed", "名称最长 60 个字符");
    patch.name = name;
  }
  if (body?.url !== undefined) {
    const url = String(body.url || "").trim();
    if (url) {
      // 出站 URL 必须过安全校验（只允许 http/https，拒绝回环/私有/保留地址）
      const check = checkOutboundUrl(url);
      if (!check.ok) return err(422, "validation_failed", check.reason || "中继 URL 不合法");
    }
    patch.url = url;
  }
  if (body?.token !== undefined) patch.token = String(body.token || "").trim() || null;
  if (body?.note !== undefined) patch.note = String(body.note || "").trim().slice(0, 200);
  if (!Object.keys(patch).length) return err(422, "validation_failed", "没有可更新的字段");

  const relay = await updateRelay(id, patch);
  if (!relay) return err(404, "not_found", "中继不存在");
  return { ok: true, data: { relay: relayForApi(relay) } };
}

const PLATFORMS = {
  cloudflare: {
    fields: ["accountId", "apiToken"],
    re: { accountId: /^[0-9a-f]{32}$/i, apiToken: /^.{8,}$/ },
  },
  vercel: { fields: ["token"], re: { token: /^.{8,}$/ } },
  deno: {
    fields: ["token", "orgDomain"],
    re: { token: /^.{8,}$/, orgDomain: /^[a-z0-9][a-z0-9-]*\.(deno\.com|deno\.net)$/ },
  },
};

/** POST /api/relays（部署；凭据只在当次请求体，扁平结构） */
export async function createHandler(body) {
  const platform = body?.platform;
  const name = String(body?.name || "").trim();
  const credentials = body?.credentials;

  if (platform === "custom") {
    const effectiveName = name || `relay-${Date.now().toString(36)}`.toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(effectiveName)) {
      return err(422, "validation_failed", "name 须匹配 [a-z0-9][a-z0-9-]{0,59}");
    }
    const url = String(body?.url || credentials?.url || "").trim();
    const token = String(body?.token || credentials?.token || "").trim() || null;
    const check = checkOutboundUrl(url);
    if (!check.ok) return err(422, "validation_failed", check.reason || "中继 URL 不合法");
    const relay = await createCustomRelay({ name: effectiveName, url, token });
    return { status: 201, body: { ok: true, data: { relay } } };
  }

  // SOCKS5 代理（2026-10-27）：url 形如 socks5://[user:pass@]host:port；
  // 目标是用户自配代理，不做 http/https 白名单校验（格式由 net/socks.js 运行时校验）。
  if (platform === "socks") {
    const effectiveName = name || `socks-${Date.now().toString(36)}`.toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(effectiveName)) {
      return err(422, "validation_failed", "name 须匹配 [a-z0-9][a-z0-9-]{0,59}");
    }
    const url = String(body?.url || credentials?.url || "").trim();
    if (!/^socks5h?:\/\//i.test(url)) {
      return err(422, "validation_failed", "SOCKS 地址必须以 socks5:// 或 socks5h:// 开头");
    }
    const relay = await createCustomRelay({ name: effectiveName, url, token: null, type: "socks" });
    return { status: 201, body: { ok: true, data: { relay } } };
  }

  if (!platform || !PLATFORMS[platform]) {
    return err(422, "validation_failed", "platform 必须是 cloudflare / vercel / deno / custom");
  }
  // name 即 CLI --name：[a-z0-9][a-z0-9-]{0,59}（空缺时由服务端生成默认名）
  const effectiveName =
    name || `relay-${Date.now().toString(36)}`.toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(effectiveName)) {
    return err(422, "validation_failed", "name 须匹配 [a-z0-9][a-z0-9-]{0,59}");
  }
  const spec = PLATFORMS[platform];
  if (!credentials || typeof credentials !== "object") {
    return err(422, "validation_failed", `缺少 credentials（需要字段：${spec.fields.join(", ")}）`);
  }
  for (const field of spec.fields) {
    const value = credentials[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      // 不回显已提交的其他凭据
      return err(422, "validation_failed", `缺少必填字段：${field}`);
    }
    if (spec.re[field] && !spec.re[field].test(value.trim())) {
      return err(422, "validation_failed", `字段格式不合法：${field}`);
    }
  }

  const { deployId: idValue, events } = await startDeployment({
    platform,
    name: effectiveName,
    credentials: { ...credentials }, // 局部快照；请求结束即不可达
  });
  return { status: 202, body: { ok: true, data: { deployId: idValue, events } } };
}

/** GET /api/relays/deployments/:deployId（SSE 兜底轮询端点的 JSON 形态） */
export async function deploymentSnapshotHandler(params) {
  const { getDeployBuffer } = await import("../services/relay-service.js");
  const buf = getDeployBuffer(params.deployId);
  if (!buf) return err(404, "not_found", "deployId 不存在或已过期");
  return {
    ok: true,
    data: { events: buf.events, done: buf.done, outcome: buf.outcome },
  };
}

/** POST /api/relays/vps/install（SSH 自动安装 Python 中继） */
export async function vpsInstallHandler(body) {
  const host = String(body?.host || "").trim();
  const user = String(body?.user || "root").trim();
  const password = String(body?.password || "");
  const name = String(body?.name || `vps-${Date.now().toString(36)}`).toLowerCase();
  if (!host || !password) return err(422, "validation_failed", "host 与 password 必填");
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(name)) return err(422, "validation_failed", "name 须匹配 [a-z0-9][a-z0-9-]{0,59}");
  let deployed;
  try {
    deployed = await installVpsRelay({
      host,
      user,
      password,
      sshPort: Number(body?.sshPort || 22),
      port: Number(body?.port || 8788),
      interfaceName: String(body?.iface || "").trim(),
    });
  } catch (e) {
    return err(502, "vps_install_failed", e.message || "VPS 安装失败");
  }
  const record = {
    id: relayId(),
    name,
    type: "vps",
    url: deployed.url,
    token: deployed.token,
    platformRef: null,
    createdAt: new Date().toISOString(),
    enabled: true,
    mock: false,
    ip: null,
    interface: body?.iface || null,
    ips: [],
    vps: deployed.vps,
    lastTest: null,
  };
  await upsertRelay(record);
  return { status: 201, body: { ok: true, data: { relay: relayForApi(record) } } };
}

/** GET /api/relays/:id/ips */
export async function vpsIpsHandler(params) {
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === params.id);
  if (!relay) return err(404, "not_found", "中继不存在");
  const { passwordEnc: _passwordEnc, ...safeVps } = relay.vps || {};
  return { ok: true, data: { ips: relay.ips || [], vps: Object.keys(safeVps).length ? safeVps : null } };
}

/** POST /api/relays/:id/ips { ip } */
export async function vpsIpAddHandler(params, body) {
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === params.id);
  if (!relay) return err(404, "not_found", "中继不存在");
  if (relay.type !== "vps") return err(422, "validation_failed", "仅 VPS 中继支持 IP 池");
  const cidr = String(body?.ip || "").trim();
  if (!cidr) return err(422, "validation_failed", "缺少 ip");
  try {
    const ips = await addVpsIp(relay, cidr);
    await upsertRelay({ ...relay, ips });
    return { ok: true, data: { ips } };
  } catch (e) {
    return err(502, "vps_ip_failed", e.message || "添加 IP 失败");
  }
}

/** DELETE /api/relays/:id/ips { ip } */
export async function vpsIpRemoveHandler(params, body) {
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === params.id);
  if (!relay) return err(404, "not_found", "中继不存在");
  if (relay.type !== "vps") return err(422, "validation_failed", "仅 VPS 中继支持 IP 池");
  const cidr = String(body?.ip || "").trim();
  if (!cidr) return err(422, "validation_failed", "缺少 ip");
  try {
    const ips = await removeVpsIp(relay, cidr);
    await upsertRelay({ ...relay, ips });
    return { ok: true, data: { ips } };
  } catch (e) {
    return err(502, "vps_ip_failed", e.message || "删除 IP 失败");
  }
}

/** POST /api/relays/:id/test（三态） */
export async function testHandler(params) {
  try {
    const result = await testRelay(params.id);
    return { ok: true, data: result };
  } catch (e) {
    if (e.code === "not_found") return err(404, "not_found", "中继不存在");
    throw e;
  }
}

/** PUT /api/relays/:id/enabled */
export async function enabledHandler(params, body) {
  if (typeof body?.enabled !== "boolean") {
    return err(422, "validation_failed", "enabled 必须是布尔值");
  }
  try {
    await setRelayEnabled(params.id, body.enabled);
    return { status: 204, body: null };
  } catch (e) {
    if (e.code === "not_found") return err(404, "not_found", "中继不存在");
    throw e;
  }
}

/** DELETE /api/relays/:id */
export async function removeHandler(params) {
  try {
    await deleteRelay(params.id);
    return { status: 204, body: null };
  } catch (e) {
    if (e.code === "not_found") return err(404, "not_found", "中继不存在");
    throw e;
  }
}

function err(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}
