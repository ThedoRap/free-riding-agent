import { Client } from "ssh2";
import { promises as dns } from "node:dns";
import { isIP } from "node:net";

/**
 * SSH 密码连接（用于 VPS 中继安装与 IP 池操作）。
 *
 * 安全约束：
 * - 只连接公网主机；拒绝 localhost / 环回 / 私有 / 保留地址（域名先解析再判定）。
 * - 密码只在本次连接期间存在；落盘由调用方用 AES-GCM 加密。
 */

function stripBrackets(host) {
  return String(host || "").replace(/^\[|\]$/g, "");
}

function isPrivateIPv4(host) {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51) ||
    (a === 203 && b === 0) ||
    a >= 224
  );
}

function isPrivateIPv6(host) {
  const value = host.toLowerCase();
  if (value === "::" || value === "::1") return true;
  if (value.startsWith("::ffff:")) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (/^f[cd]/.test(value)) return true;
  if (/^ff/.test(value)) return true;
  if (value.startsWith("2001:db8")) return true;
  return false;
}

function forbiddenAddress(address) {
  const host = stripBrackets(address);
  const version = isIP(host);
  if (version === 4) return isPrivateIPv4(host);
  if (version === 6) return isPrivateIPv6(host);
  return false;
}

export async function validateSshTarget(host, port) {
  const value = stripBrackets(host);
  if (!value || value.length > 253) {
    const err = new Error("VPS host 不合法");
    err.code = "vps_validation";
    throw err;
  }
  const lower = value.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) {
    const err = new Error("拒绝连接 localhost / .local 主机");
    err.code = "vps_validation";
    throw err;
  }
  if (forbiddenAddress(value)) {
    const err = new Error("拒绝连接环回 / 私有 / 保留地址");
    err.code = "vps_validation";
    throw err;
  }
  if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
    const err = new Error("SSH 端口不合法");
    err.code = "vps_validation";
    throw err;
  }
  if (!isIP(value)) {
    let addresses;
    try {
      addresses = await dns.lookup(value, { all: true });
    } catch {
      const err = new Error(`无法解析 VPS host：${value}`);
      err.code = "vps_validation";
      throw err;
    }
    if (addresses.some((item) => forbiddenAddress(item.address))) {
      const err = new Error("VPS 域名解析到环回 / 私有 / 保留地址，已拒绝连接");
      err.code = "vps_validation";
      throw err;
    }
  }
  return value;
}

function connect(vps) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const timer = setTimeout(() => {
      conn.end();
      reject(new Error("SSH 连接超时"));
    }, 25000);
    conn
      .on("ready", () => {
        clearTimeout(timer);
        resolve(conn);
      })
      .on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`SSH 连接失败：${err.message}`));
      })
      .connect({
        host: stripBrackets(vps.host),
        port: Number(vps.sshPort || 22),
        username: String(vps.user || "root"),
        password: String(vps.password || ""),
        readyTimeout: 20000,
        keepaliveInterval: 10000,
      });
  });
}

function execCommand(conn, command, input = null) {
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      let stdout = "";
      let stderr = "";
      stream
        .on("close", (code) => resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }))
        .on("data", (chunk) => (stdout += chunk.toString("utf8")))
        .stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
      if (input != null) stream.end(input);
    });
  });
}

function uploadFile(conn, localPath, remotePath) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) {
        reject(err);
        return;
      }
      sftp.fastPut(localPath, remotePath, (putErr) => {
        sftp.end();
        if (putErr) reject(putErr);
        else resolve();
      });
    });
  });
}

export async function withSsh(vps, fn) {
  await validateSshTarget(vps.host, vps.sshPort || 22);
  if (!String(vps.password || "")) {
    const err = new Error("需要 SSH 密码");
    err.code = "vps_validation";
    throw err;
  }
  const conn = await connect(vps);
  try {
    return await fn({
      exec: (command, input) => execCommand(conn, command, input),
      upload: (localPath, remotePath) => uploadFile(conn, localPath, remotePath),
    });
  } finally {
    conn.end();
  }
}
