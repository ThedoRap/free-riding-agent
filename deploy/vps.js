import { randomBytes } from "node:crypto";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { withSsh } from "./ssh-client.js";
import { encryptField, decryptField, keyringKey } from "../accounts/store.js";

/**
 * VPS 中继安装与出口 IP 管理（SSH 密码 + Python 标准库）。
 *
 * - 使用 ssh2 做密码认证，不再要求私钥路径；不需要本机安装 ssh/scp。
 * - 密码只在连接期间使用；落盘用 AES-256-GCM 保存 passwordEnc。
 * - 远端命令全部是静态字符串；动态参数先上传为 JSON 文件，再由固定脚本读取，
 *   完全不把用户输入拼进 shell 命令。
 * - 需要 root 或免密 sudo；否则会明确报错。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const RELAY_TEMPLATE = join(HERE, "..", "templates", "vps-relay.py");
const REMOTE_SETUP = "/tmp/freeload-relay-setup.py";
const REMOTE_CONFIG = "/tmp/freeload-relay-config.json";
const REMOTE_RELAY = "/tmp/freeload-relay.py";

const HOST_RE = /^[a-zA-Z0-9.:[\]-]{1,253}$/;
const USER_RE = /^[a-zA-Z0-9_.-]{1,32}$/;
const IFACE_RE = /^[a-zA-Z0-9_.:-]{1,32}$/;
const IPV4_CIDR_RE = /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const IPV6_CIDR_RE = /^[0-9a-fA-F:]+\/\d{1,3}$/;

const SETUP_SCRIPT = `import json
import os
import shutil
import subprocess
import sys


def run(args, ignore=False):
    proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if proc.returncode != 0 and not ignore:
        detail = (proc.stderr or proc.stdout or "command failed")[:500]
        sys.stderr.write(detail)
        sys.exit(proc.returncode)


def write(path, content):
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(content)


with open("/tmp/freeload-relay-config.json", "r", encoding="utf-8") as handle:
    cfg = json.load(handle)
action = cfg.get("action")
env_path = "/etc/freeload-agent-relay.env"
unit_path = "/etc/systemd/system/freeload-agent-relay.service"

if action == "install":
    os.makedirs("/opt/freeload-agent-relay", exist_ok=True)
    shutil.copyfile(cfg["relay_source"], "/opt/freeload-agent-relay/relay.py")
    os.chmod("/opt/freeload-agent-relay/relay.py", 0o755)
    write(unit_path, cfg["systemd_unit"])
    write(env_path, cfg["env_content"])
    os.chmod(env_path, 0o600)
    run(["systemctl", "daemon-reload"])
    run(["systemctl", "enable", "freeload-agent-relay"])
    run(["systemctl", "restart", "freeload-agent-relay"])
elif action == "ip_add":
    run(["ip", "addr", "add", cfg["cidr"], "dev", cfg["interface"]], ignore=True)
    write(env_path, cfg["env_content"])
    os.chmod(env_path, 0o600)
    # 连续添加多个 IP 时，每次 restart 都会触发 systemd 的启动频率限制
    # （start-limit-hit），导致后面几个 IP 的服务起不来。这里先 reset-failed
    # 清掉失败计数再启动，避免批量添加时互相踩踏。
    run(["systemctl", "reset-failed", "freeload-agent-relay"], ignore=True)
    run(["systemctl", "restart", "freeload-agent-relay"])
elif action == "ip_del":
    run(["ip", "addr", "del", cfg["cidr"], "dev", cfg["interface"]], ignore=True)
    write(env_path, cfg["env_content"])
    os.chmod(env_path, 0o600)
    run(["systemctl", "reset-failed", "freeload-agent-relay"], ignore=True)
    run(["systemctl", "restart", "freeload-agent-relay"])
else:
    sys.stderr.write("unknown action")
    sys.exit(2)

print("ok")
`;

function assert(condition, message) {
  if (!condition) {
    const err = new Error(message);
    err.code = "vps_validation";
    throw err;
  }
}

function validateCidr(cidr) {
  return IPV4_CIDR_RE.test(cidr) || IPV6_CIDR_RE.test(cidr);
}

function validateVps(vps) {
  assert(HOST_RE.test(vps.host || ""), "VPS host 含非法字符");
  assert(USER_RE.test(vps.user || ""), "VPS user 含非法字符");
  assert(typeof vps.password === "string" && vps.password.length > 0 && vps.password.length <= 512, "需要 SSH 密码");
  assert(Number.isInteger(vps.sshPort || 22) && (vps.sshPort || 22) > 0 && (vps.sshPort || 22) < 65536, "SSH 端口不合法");
  assert(Number.isInteger(vps.remotePort || 8788) && (vps.remotePort || 8788) > 0 && (vps.remotePort || 8788) < 65536, "中继端口不合法");
  assert(!vps.interfaceName || IFACE_RE.test(vps.interfaceName), "网卡名不合法");
}

function envFile(token, port, ips) {
  return [
    `RELAY_TOKEN=${token}`,
    `RELAY_PORT=${port}`,
    "RELAY_BIND=0.0.0.0",
    `RELAY_IPS=${(ips || []).join(",")}`,
    "",
  ].join("\n");
}

const SYSTEMD_UNIT = `[Unit]
Description=Freeload Agent Relay
After=network-online.target

[Service]
EnvironmentFile=/etc/freeload-agent-relay.env
ExecStart=/usr/bin/python3 /opt/freeload-agent-relay/relay.py
Restart=always
RestartSec=3
User=root

[Install]
WantedBy=multi-user.target
`;

async function withTempFile(content, suffix, fn) {
  const path = join(HERE, "..", `.relay-tmp-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}${suffix}`);
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  try {
    return await fn(path);
  } finally {
    await unlink(path).catch(() => {});
  }
}

async function runSetup(vps, ctx, payload) {
  await withTempFile(SETUP_SCRIPT, ".py", (setupPath) => ctx.upload(setupPath, REMOTE_SETUP));
  await withTempFile(JSON.stringify(payload), ".json", (configPath) => ctx.upload(configPath, REMOTE_CONFIG));
  const res = vps.user === "root"
    ? await ctx.exec("python3 /tmp/freeload-relay-setup.py")
    : await ctx.exec("sudo -n python3 /tmp/freeload-relay-setup.py");
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "远端安装脚本失败").slice(0, 500));
  }
  return res.stdout;
}

function publicVps(vps, passwordEnc) {
  return {
    host: vps.host,
    user: vps.user,
    sshPort: vps.sshPort,
    remotePort: vps.remotePort,
    interfaceName: vps.interfaceName || "",
    passwordEnc,
  };
}

function vpsWithPassword(vpsRecord) {
  const password = vpsRecord?.passwordEnc ? decryptField(keyringKey(), vpsRecord.passwordEnc) : null;
  if (!password) {
    const err = new Error("该中继没有保存可用的 SSH 密码，请重新安装 VPS 中继");
    err.code = "vps_validation";
    throw err;
  }
  return {
    host: String(vpsRecord.host || "").trim(),
    user: String(vpsRecord.user || "root").trim(),
    sshPort: Number(vpsRecord.sshPort || 22),
    remotePort: Number(vpsRecord.remotePort || 8788),
    interfaceName: String(vpsRecord.interfaceName || "").trim(),
    password,
  };
}

/**
 * 安装 VPS 中继。返回 { url, token, vps }；vps 中只含加密后的密码。
 */
export async function installVpsRelay(opts) {
  const vps = {
    host: String(opts.host || "").trim(),
    user: String(opts.user || "root").trim(),
    password: String(opts.password || ""),
    sshPort: Number(opts.sshPort || 22),
    remotePort: Number(opts.port || 8788),
    interfaceName: String(opts.interfaceName || "").trim(),
  };
  validateVps(vps);

  const token = randomBytes(24).toString("base64url");
  const localScript = await readFile(RELAY_TEMPLATE, "utf8");

  await withSsh(vps, async (ctx) => {
    const python = await ctx.exec("command -v python3");
    assert(python.code === 0 && python.stdout.includes("python3"), "远端未安装 python3（建议 Ubuntu/Debian 执行 apt install python3）");

    await withTempFile(localScript, ".py", (relayPath) => ctx.upload(relayPath, REMOTE_RELAY));
    await runSetup(vps, ctx, {
      action: "install",
      relay_source: REMOTE_RELAY,
      systemd_unit: SYSTEMD_UNIT,
      env_content: envFile(token, vps.remotePort, []),
    });
  });

  return {
    url: `http://${vps.host}:${vps.remotePort}`,
    token,
    vps: publicVps(vps, encryptField(keyringKey(), vps.password)),
  };
}

/** 在 VPS 上增加一个出口 IP，并同步到中继白名单。 */
export async function addVpsIp(relay, cidr) {
  assert(validateCidr(cidr), "IP/CIDR 格式不合法，例如 203.0.113.10/32");
  const vps = vpsWithPassword(relay.vps || {});
  validateVps(vps);
  assert(vps.interfaceName, "中继记录缺少网卡名（interface）");
  const ips = [...new Set([...(relay.ips || []), cidr])];
  await withSsh(vps, async (ctx) => {
    await runSetup(vps, ctx, {
      action: "ip_add",
      cidr,
      interface: vps.interfaceName,
      env_content: envFile(relay.token, vps.remotePort, ips),
    });
  });
  return ips;
}

/** 删除 VPS 上的出口 IP。 */
export async function removeVpsIp(relay, cidr) {
  assert(validateCidr(cidr), "IP/CIDR 格式不合法");
  const vps = vpsWithPassword(relay.vps || {});
  validateVps(vps);
  assert(vps.interfaceName, "中继记录缺少网卡名（interface）");
  const ips = (relay.ips || []).filter((ip) => ip !== cidr);
  await withSsh(vps, async (ctx) => {
    await runSetup(vps, ctx, {
      action: "ip_del",
      cidr,
      interface: vps.interfaceName,
      env_content: envFile(relay.token, vps.remotePort, ips),
    });
  });
  return ips;
}
