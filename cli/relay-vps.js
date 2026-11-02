import { installVpsRelay, addVpsIp, removeVpsIp } from "../deploy/vps.js";
import { readRelays, upsertRelay } from "../store/relays-store.js";
import { relayId } from "../util/id.js";
import { tokenTail } from "../util/token.js";

/**
 * relay vps install / ip-add / ip-del / ips
 *
 * VPS 中继 = 在用户自己的服务器上安装一个 Python 转发器；
 * 每个出口 IP 通过 `ip addr add` 挂到指定网卡，并写入中继白名单。
 */

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--") && args[i + 1] !== undefined) {
      flags[args[i].slice(2)] = args[++i];
    } else {
      rest.push(args[i]);
    }
  }
  return { flags, rest };
}

export async function runRelayVpsInstall(args, { stdout, stderr }) {
  const { flags } = parseFlags(args);
  if (!flags.host || !flags.password) {
    stderr("用法：relay vps install --host <ip> --user <user> --password <ssh-password> [--ssh-port 22] [--port 8788] [--iface eth0] [--name <name>]");
    return 2;
  }
  const name = (flags.name || `vps-${Date.now().toString(36)}`).toLowerCase();
  stdout(`正在安装 VPS 中继到 ${flags.user || "root"}@${flags.host} …`);
  let deployed;
  try {
    deployed = await installVpsRelay({
      host: flags.host,
      user: flags.user || "root",
      password: flags.password,
      sshPort: Number(flags["ssh-port"] || 22),
      port: Number(flags.port || 8788),
      interfaceName: flags.iface || "",
    });
  } catch (err) {
    stderr(`安装失败：${err.message}`);
    return 1;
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
    interface: flags.iface || null,
    ips: [],
    vps: deployed.vps,
    lastTest: null,
  };
  await upsertRelay(record);
  stdout(`VPS 中继已安装：${record.id}  ${record.url}  token 尾号 ${tokenTail(record.token)}`);
  stdout("下一步：用 relay vps ip-add <id> <ip>/32 添加入口 IP，然后 relay test <id> 验证。");
  return 0;
}

export async function runRelayVpsIpAdd(args, { stdout, stderr }) {
  const [id, cidr] = args;
  if (!id || !cidr) {
    stderr("用法：relay vps ip-add <relayId> <ip>/<prefix>");
    return 2;
  }
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === id);
  if (!relay) {
    stderr(`未找到中继：${id}`);
    return 2;
  }
  try {
    const ips = await addVpsIp(relay, cidr);
    await upsertRelay({ ...relay, ips });
    stdout(`已添加出口 IP：${cidr}；当前 IP 池：${ips.join(", ") || "（空）"}`);
    return 0;
  } catch (err) {
    stderr(`添加失败：${err.message}`);
    return 1;
  }
}

export async function runRelayVpsIpDel(args, { stdout, stderr }) {
  const [id, cidr] = args;
  if (!id || !cidr) {
    stderr("用法：relay vps ip-del <relayId> <ip>/<prefix>");
    return 2;
  }
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === id);
  if (!relay) {
    stderr(`未找到中继：${id}`);
    return 2;
  }
  try {
    const ips = await removeVpsIp(relay, cidr);
    await upsertRelay({ ...relay, ips });
    stdout(`已删除出口 IP：${cidr}；当前 IP 池：${ips.join(", ") || "（空）"}`);
    return 0;
  } catch (err) {
    stderr(`删除失败：${err.message}`);
    return 1;
  }
}

export async function runRelayVpsIps(args, { stdout, stderr }) {
  const id = args[0];
  if (!id) {
    stderr("用法：relay vps ips <relayId>");
    return 2;
  }
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === id);
  if (!relay) {
    stderr(`未找到中继：${id}`);
    return 2;
  }
  stdout(`${relay.id}  ${relay.name}  ${relay.url}`);
  stdout(`网卡：${relay.vps?.interfaceName || relay.interface || "未设置"}`);
  stdout(`IP 池：${(relay.ips || []).join(", ") || "（空）"}`);
  return 0;
}
