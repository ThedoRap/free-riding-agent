import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { logInfo, logWarn } from "../gateway/logbuf.js";
import { parseClashProxies, nodeSlug, describeNode } from "../net/clash-subscription.js";

/**
 * Clash 订阅 → 中继 的桥。
 *
 * ── 为什么必须借 mihomo，不能纯 Node ────────────────────────
 * 订阅里的节点是 **VLESS + REALITY + xtls-rprx-vision + Chrome 指纹**。
 * REALITY 需要伪造一个浏览器 TLS ClientHello（含 uTLS 的各种扩展顺序），
 * 这在 Node 的 tls 模块里做不到（不能自定义 ClientHello）。所以协议终结交给
 * mihomo（机器上已有 v1.19.30，原生支持全套），我们只做两件事：
 *   ① 生成一份 mihomo 配置：每个节点一个 `listeners` 项（type=socks）
 *   ② 把每个 listener 变成一个普通 SOCKS5 中继（网关早就支持 socks 通道）
 *
 * 这样「Clash 协议适配」变成 mihomo 的事，网关侧永远只见 SOCKS5 ——
 * 新增协议（hy2/tuic/ss/vmess...）不用改我们一行代码。
 *
 * ── 独立实例，不碰系统那个 mihomo ───────────────────────────
 * 系统 mihomo 在 127.0.0.1:1080 跑着别的订阅与分流规则；我们**另起一个**
 * 实例（独立配置目录 + 21000+ 端口段），互不影响。
 */

/** 我们自己的实例目录（不碰 /root/.config/mihomo）。 */
export const GW_MIHOMO_DIR = join(homedir(), ".codebuddy-gateway", "mihomo-sub");
const CONFIG_FILE = join(GW_MIHOMO_DIR, "config.yaml");
const LOG_FILE = join(GW_MIHOMO_DIR, "mihomo.log");
const PID_FILE = join(GW_MIHOMO_DIR, "mihomo.pid");

/** 每个节点 SOCKS 端口的起点（21001 起）。 */
export const PORT_BASE = 21001;
/** 单实例最多节点数（端口段上限，也避免配置过大）。 */
export const MAX_NODES = 96;

/** mihomo 可执行文件位置（可用环境变量覆盖）。 */
export function mihomoBinary() {
  return process.env.GW_MIHOMO_BIN || "/usr/local/bin/mihomo";
}

/** 该节点能否交给 mihomo（只需有 type/server/port —— 其余字段原样透传）。 */
export function isUsableNode(node) {
  return Boolean(node && node.type && node.server && Number(node.port) > 0);
}

/**
 * 由订阅节点生成 mihomo 配置 + 中继端口映射。
 *
 * @param {Array<object>} nodes  解析出的 Clash 节点
 * @returns {{ config: object, assignments: Array<{slug,node,port,relayName}> }}
 */
export function buildMihomoConfig(nodes) {
  const usable = nodes.filter(isUsableNode).slice(0, MAX_NODES);

  // slug 去重：两个节点可能规范化成同一个 slug（"HK-1" 与 "hk 1"），
  // 撞名会让 relay 名字/端口互相覆盖 → 加序号后缀保证唯一。
  const usedSlugs = new Map();
  const assignments = [];
  for (const node of usable) {
    const base = nodeSlug(node);
    const seen = (usedSlugs.get(base) || 0) + 1;
    usedSlugs.set(base, seen);
    const slug = seen === 1 ? base : `${base}-${seen}`;
    const port = PORT_BASE + assignments.length;
    assignments.push({ slug, node, port, relayName: `clash-${slug}` });
  }

  const config = {
    // 不开放任何全局入口：只靠 listeners 暴露，避免这个实例变成开放代理
    "mixed-port": 0,
    "allow-lan": false,
    mode: "rule",
    "log-level": "warning",
    // 不写缓存文件：该目录在单元里是 ReadOnlyPaths（配置不该被改），
    // 留着 cache 会每 60s 刷一条 "can't open cache file ... read-only file system" 告警。
    // 我们只用固定 listeners，缓存对功能没有价值。
    profile: { "store-selected": false, "store-fake-ip": false },
    // DNS 走远程解析（节点域名不该由本机解析，否则又被污染）
    dns: {
      enable: true,
      "enhanced-mode": "fake-ip",
      "fake-ip-range": "198.18.0.1/16",
      nameserver: ["1.1.1.1", "8.8.8.8"],
    },
    proxies: assignments.map((a) => a.node),
    "proxy-groups": [
      {
        name: "GW-AUTO",
        type: "select",
        proxies: assignments.map((a) => a.node.name),
      },
    ],
    // 每个节点一个 SOCKS 入站，绑定回环 —— 网关只从本机连，不对外。
    listeners: assignments.map((a) => ({
      name: `gw-${a.slug}`,
      type: "socks",
      port: a.port,
      listen: "127.0.0.1",
      proxy: a.node.name,
    })),
    // listeners 直接指定 proxy，规则不会命中；保留 MATCH 让 mihomo 配置合法
    rules: ["MATCH,GW-AUTO"],
  };

  return { config, assignments };
}

/** 极简 YAML 序列化（只覆盖 buildMihomoConfig 产出的形状）。
 *
 * 关键约定：嵌套块（对象/非空数组）返回的字符串**必须以换行开头**，调用方
 * 用 `${pad}${key}:${body}` 拼接。早期版本在部分分支返回了不带换行的结果，
 * 拼出 `dns:  enable: true` 这种同一行两键的非法 YAML —— mihomo 直接拒绝。
 */
export function toYaml(value, indent = 0) {
  const pad = " ".repeat(indent);
  const isPlainKey = (k) => /^[A-Za-z_][\w-]*$/.test(k);
  if (Array.isArray(value)) {
    if (value.length === 0) return "\n" + `${pad}[]`;
    const lines = [];
    for (const item of value) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        // 对象数组：`- key: v` 起头，后续键与 `-` 对齐（缩进 indent+2）
        const body = toYaml(item, indent + 2);
        const bodyLines = body.replace(/^\n/, "").split("\n");
        lines.push(`${pad}- ${bodyLines[0].replace(new RegExp(`^${" ".repeat(indent + 2)}`), "")}`);
        for (const l of bodyLines.slice(1)) lines.push(l);
      } else {
        lines.push(`${pad}- ${formatScalar(item)}`);
      }
    }
    return "\n" + lines.join("\n");
  }
  if (value && typeof value === "object") {
    const lines = [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null) continue;
      const key = isPlainKey(k) ? k : JSON.stringify(k);
      if (Array.isArray(v)) {
        if (v.length === 0) {
          lines.push(`${pad}${key}: []`);
          continue;
        }
        lines.push(`${pad}${key}:${toYaml(v, indent + 2)}`);
        continue;
      }
      if (v && typeof v === "object") {
        const entries = Object.entries(v).filter(([, x]) => x !== undefined && x !== null);
        if (entries.length === 0) {
          lines.push(`${pad}${key}: {}`);
          continue;
        }
        // 一层浅对象用 inline map（Clash 里 reality-opts 等惯用写法），
        // 更深则递归展开（保持换行契约）
        const allScalar = entries.every(([, x]) => !x || typeof x !== "object");
        if (allScalar) {
          lines.push(`${pad}${key}: ${inlineMap(v)}`);
        } else {
          lines.push(`${pad}${key}:${toYaml(v, indent + 2)}`);
        }
        continue;
      }
      lines.push(`${pad}${key}: ${formatScalar(v)}`);
    }
    return "\n" + lines.join("\n");
  }
  return " " + formatScalar(value);
}

/** 一层浅对象压成 Clash 常见的 inline map（reality-opts 之类）。 */
function inlineMap(obj) {
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (v && typeof v === "object") {
      if (Array.isArray(v)) {
        parts.push(`${k}: [${v.map(formatScalar).join(", ")}]`);
      } else {
        // 二层再压不下了，退化成 JSON（mihomo 接受 JSON 值）
        parts.push(`${k}: ${JSON.stringify(v)}`);
      }
    } else parts.push(`${k}: ${formatScalar(v)}`);
  }
  return `{ ${parts.join(", ")} }`;
}

/** YAML 标量：字符串一律加单引号（节点名/密码里常有特殊字符）。 */
function formatScalar(v) {
  if (v === true) return "true";
  if (v === false) return "false";
  if (v === null) return "null";
  if (typeof v === "number") return String(v);
  const text = String(v);
  // 纯数字/布尔形态的字符串必须加引号，否则被当成别的类型
  if (/^-?\d+(\.\d+)?$/.test(text) || text === "true" || text === "false") {
    return `"${text}"`;
  }
  return `'${text.replace(/'/g, "''")}'`;
}

/** 当前托管实例是否在跑（读 pid 文件 + kill 0）。 */
export async function mihomoRunning() {
  if (!existsSync(PID_FILE)) return null;
  const pid = Number(String(await readFile(PID_FILE, "utf8")).trim());
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** 停掉托管实例。 */
export async function stopManagedMihomo() {
  // 有 systemd 就交给它停单元：手动 kill 会被单元的 Restart=on-failure 立刻拉回来
  if (systemctlAvailable()) {
    const wasActive = (await systemctlOut("is-active", MIHOMO_UNIT)).stdout.trim() === "active";
    if (wasActive) await stopManagedUnit();
    await rm(PID_FILE, { force: true }).catch(() => {});
    return wasActive;
  }

  const pid = await mihomoRunning();
  if (!pid) {
    await rm(PID_FILE, { force: true }).catch(() => {});
    return false;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // 已消失
  }
  for (let i = 0; i < 25; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      process.kill(pid, 0);
    } catch {
      await rm(PID_FILE, { force: true }).catch(() => {});
      return true;
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
  await rm(PID_FILE, { force: true }).catch(() => {});
  return true;
}

/**
 * 在**网关的 cgroup 之外**运行 mihomo。
 *
 * ── 为什么不能由网关 spawn ─────────────────────────────────
 * systemd 默认 `KillMode=control-group`：服务停止/重启时把该服务 cgroup 里的
 * **所有**进程一起杀掉。`spawn({ detached: true })` 只脱离进程组，**没脱离
 * cgroup** —— 所以 mihomo 照样被连带杀掉。
 * 2026-10-28 实测：手动 `node bin/cli.js serve` 起的 mihomo 能活；同样代码经
 * `systemctl restart` 起来，mihomo 秒死、21001+ 端口全灭，且**日志毫无线索**
 *（它不是「启动失败」，而是「起来后被顺手杀了」）。
 *
 * 也试过 `systemd-run --scope`：仍在调用者的 cgroup/slice 里，同样被杀。
 *
 * 最终方案：**独立的 systemd 单元** `gw-mihomo.service`（见 deploy/gw-mihomo.service）。
 * 网关只负责「写配置 + systemctl restart gw-mihomo」，两者是兄弟关系：
 * 网关重启不波及它，开机由 systemd 自动拉起（`systemctl enable`）。
 * 这样也顺带解决了「机器重启后没人拉起 mihomo」的问题，无需网关再做启动恢复。
 */
export const MIHOMO_UNIT = "gw-mihomo";

function systemctlAvailable() {
  return existsSync("/run/systemd/system");
}

/** 跑 systemctl 并拿 stdout（ESM 版；上面的 launch/stop 只管成功与否）。 */
async function systemctlOut(...args) {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile("systemctl", args, { timeout: 20_000 }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || "") });
    });
  });
}

/** 启动/重启托管单元（systemd 会保证它不在网关的 cgroup 里）。 */
async function startManagedUnit() {
  const { execFile } = await import("node:child_process");
  const run = (args) =>
    new Promise((resolve) => {
      execFile("systemctl", args, { timeout: 25_000 }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || "") });
      });
    });
  // daemon-reload：单元文件可能刚由部署脚本放进 /etc/systemd/system
  await run(["daemon-reload"]);
  const restart = await run(["restart", MIHOMO_UNIT]);
  if (!restart.ok) {
    return { ok: false, error: (restart.stderr || restart.stdout || "systemctl restart 失败").slice(0, 300) };
  }
  return { ok: true };
}

/** 停托管单元。 */
async function stopManagedUnit() {
  const { execFile } = await import("node:child_process");
  await new Promise((resolve) => {
    execFile("systemctl", ["stop", MIHOMO_UNIT], { timeout: 20_000 }, () => resolve());
  });
}

/** 从进程名反查 mihomo pid（systemd 起的情况下拿不到直接 pid）。 */
async function findMihomoPid() {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile("pgrep", ["-f", `mihomo -d ${GW_MIHOMO_DIR}`], (err, stdout) => {
      if (err) return resolve(null);
      const pid = Number(String(stdout).trim().split("\n")[0]);
      resolve(Number.isFinite(pid) && pid > 0 ? pid : null);
    });
  });
}

/**
 * 网关启动时的「确保在跑」。
 *
 * 使用独立单元后，开机由 systemd 自己拉起（enabled），网关**不需要**再 spawn；
 * 这里只做兜底：单元没启用/没在跑时尝试启动一次，并给出明确日志。
 */
export async function ensureManagedMihomoOnBoot() {
  if (!existsSync(CONFIG_FILE)) return { started: false, error: null, reason: "no-config" };
  if (!systemctlAvailable()) {
    // 无 systemd 的宿主（开发机/容器）：退回 detached spawn，至少能用
    const running = await mihomoRunning();
    if (running) return { started: false, error: null, reason: "already-running" };
    const bin = mihomoBinary();
    if (!existsSync(bin)) return { started: false, error: `找不到 mihomo：${bin}` };
    const { spawn } = await import("node:child_process");
    const child = spawn(bin, ["-d", GW_MIHOMO_DIR, "-f", CONFIG_FILE], { detached: true, stdio: "ignore" });
    child.unref();
    if (child.pid) await writeFile(PID_FILE, String(child.pid), "utf8");
    const applied = await readAppliedNodes();
    const { assignments } = buildMihomoConfig(applied || []);
    const ready = assignments.length === 0 ? true : await waitPorts(assignments.map((a) => a.port), 12_000);
    return { started: true, pid: child.pid || null, ports: assignments.length, ready, via: "spawn" };
  }

  // systemd 路径：先看单元是否活着
  const active = await systemctlOut("is-active", MIHOMO_UNIT);
  if (active.stdout.trim() === "active") {
    await refreshPidFile();
    return { started: false, error: null, reason: "already-running", via: "systemd" };
  }

  const started = await startManagedUnit();
  if (!started.ok) return { started: false, error: started.error };

  const applied = await readAppliedNodes();
  const { assignments } = buildMihomoConfig(applied || []);
  const ready = assignments.length === 0 ? true : await waitPorts(assignments.map((a) => a.port), 15_000);
  await refreshPidFile();
  return { started: true, pid: await mihomoRunning(), ports: assignments.length, ready, via: "systemd" };
}

/** 把 systemd 实际 pid 写进 pid 文件（mihomoRunning 依赖它）。 */
async function refreshPidFile() {
  const pid = await findMihomoPid();
  if (pid) await writeFile(PID_FILE, String(pid), "utf8").catch(() => {});
  return pid;
}

/**
 * 应用一份订阅：写配置 → (重)启 mihomo → 返回端口分配。
 *
 * @returns {{ assignments, started: boolean, error?: string }}
 */
export async function applySubscription(nodes, { restart = true } = {}) {
  const { config, assignments } = buildMihomoConfig(nodes);
  if (assignments.length === 0) {
    await stopManagedMihomo();
    await rm(CONFIG_FILE, { force: true }).catch(() => {});
    return { assignments: [], started: false, error: "订阅里没有可用节点" };
  }

  const bin = mihomoBinary();
  if (!existsSync(bin)) {
    return { assignments, started: false, error: `找不到 mihomo 可执行文件：${bin}` };
  }

  await mkdir(GW_MIHOMO_DIR, { recursive: true });
  // toYaml 对嵌套块返回以换行开头的字符串（见其注释），顶层要剥掉首个换行
  await writeFile(CONFIG_FILE, toYaml(config).replace(/^\n/, ""), "utf8");

  if (!restart) return { assignments, started: false };

  await stopManagedMihomo();

  // 先 --check 校验配置：mihomo 拒绝配置时直接报错，比事后连不上好排查
  const check = await runMihomo(["-d", GW_MIHOMO_DIR, "-f", CONFIG_FILE, "-t"]);
  if (check.code !== 0) {
    const detail = (check.stderr || check.stdout || "").slice(0, 600);
    logWarn("relay", `mihomo 配置校验失败：${detail}`);
    return { assignments, started: false, error: `配置校验失败：${detail}` };
  }

  // 交给独立 systemd 单元启动（不在网关 cgroup 里，网关重启不会连带杀掉）
  let started = false;
  let launchVia = "spawn";
  if (systemctlAvailable()) {
    const r = await startManagedUnit();
    if (!r.ok) {
      logWarn("relay", `gw-mihomo 启动失败：${r.error}`);
      return { assignments, started: false, error: r.error };
    }
    started = true;
    launchVia = "systemd";
  } else {
    // 无 systemd 的宿主：detached spawn 兜底
    const { spawn } = await import("node:child_process");
    const child = spawn(bin, ["-d", GW_MIHOMO_DIR, "-f", CONFIG_FILE], { detached: true, stdio: "ignore" });
    child.unref();
    started = true;
    launchVia = "spawn";
  }
  const pid = await refreshPidFile();

  // 等端口就绪（最多 15s）：listener 起来前建立的 relay 一测就是 unreachable
  const ready = await waitPorts(assignments.map((a) => a.port), 15_000);
  if (!ready) {
    logWarn("relay", `mihomo 已启动但端口未就绪（pid=${pid}，launch=${launchVia}）`);
    return { assignments, started, pid, error: "进程已启动但监听端口未就绪" };
  }

  logInfo("relay", `Clash 订阅已应用：${assignments.length} 个节点 → SOCKS 中继（端口 ${PORT_BASE}+）`);
  return { assignments, started: true };
}

/** 跑一次 mihomo 并等它退出（用于 -t 校验）。 */
function runMihomo(args) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(mihomoBinary(), args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: String(err.message || err) });
      return;
    }
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 10_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err.message || err) });
    });
  });
}

/** 等一组本地端口进入 LISTEN（用 net.connect 探测，比读 /proc 通用）。 */
async function waitPorts(ports, timeoutMs) {
  const net = await import("node:net");
  const probe = (port) =>
    new Promise((resolve) => {
      const sock = net.connect({ host: "127.0.0.1", port });
      const done = (ok) => {
        sock.destroy();
        resolve(ok);
      };
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
      sock.setTimeout(800, () => done(false));
    });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const results = await Promise.all(ports.map(probe));
    if (results.every(Boolean)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** 读回当前托管配置里的节点（面板展示用）。 */
export async function readAppliedNodes() {
  const text = await readFile(CONFIG_FILE, "utf8").catch(() => null);
  if (!text) return null;
  const { proxies } = parseClashProxies(text);
  return proxies.map(describeNode);
}

export { describeNode, nodeSlug };
