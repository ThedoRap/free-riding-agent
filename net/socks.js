import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

/**
 * SOCKS5 出站通道（2026-10-27，中继类型 socks）。
 *
 * 零依赖实现：SOCKS5 CONNECT 握手（支持无鉴权 / 用户名密码）→ 隧道 Socket 上
 * 直接跑 http/https 请求，响应转成 WHATWG Response（body 为 Web 流，兼容
 * SSE 管道）。域名默认交给代理端解析（等同 socks5h，抗 DNS 污染）。
 *
 * 代理地址形态：socks5://[user:pass@]host:port（socks5h:// 同样接受）。
 */

const PROXY_URL_RE = /^socks5h?:\/\//i;

/** URL 形态判断（用于 relay 记录）：整串以 socks5/socks5h 开头。 */
export function isSocksUrl(url) {
  return PROXY_URL_RE.test(String(url || ""));
}

/**
 * `URL.protocol` 的形态判断。
 *
 * ⚠️ 不能用 PROXY_URL_RE 测 protocol：那个正则要求 `://`，而 protocol **永远不含
 * 斜杠**（`socks5://h:1` 的 protocol 是 `"socks5:"`）。曾因此把合法的
 * `socks5://` 也判成非法，导致所有 SOCKS 中继在发请求时报「必须是 socks5:// 开头」
 * —— 明明它就是 socks5://。2026-10-28 接 Clash 订阅时线上实测撞到。
 */
const PROXY_PROTOCOL_RE = /^socks5h?:$/i;

/** 解析 socks5://[user:pass@]host:port → { host, port, username, password } */
export function parseSocksProxy(url) {
  const parsed = new URL(String(url));
  if (!PROXY_PROTOCOL_RE.test(parsed.protocol)) {
    throw new Error(`SOCKS 代理地址必须是 socks5:// 开头：${url}`);
  }
  const port = Number(parsed.port) || 1080;
  if (!parsed.hostname) throw new Error("SOCKS 代理缺少主机名");
  return {
    host: parsed.hostname,
    port,
    username: parsed.username ? decodeURIComponent(parsed.username) : "",
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
  };
}

/** 等待 Socket 上指定字节数的数据（SOCKS 握手响应都很短，一次缓冲足够）。 */
function readAtLeast(socket, bytes, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("SOCKS 握手超时"));
    }, timeoutMs);
    const onReadable = () => {
      const buf = socket.read();
      if (!buf) return;
      clearTimeout(timer);
      socket.removeListener("readable", onReadable);
      socket.removeListener("error", onError);
      if (buf.length < bytes) {
        reject(new Error("SOCKS 握手响应不完整"));
        socket.destroy();
        return;
      }
      resolve(buf);
    };
    const onError = (err) => {
      clearTimeout(timer);
      socket.removeListener("readable", onReadable);
      reject(err);
    };
    socket.on("readable", onReadable);
    socket.once("error", onError);
  });
}

/**
 * SOCKS5 CONNECT：与代理完成握手并连到 destHost:destPort。
 * 返回已建立隧道的 Socket（后续字节即目标服务器的响应流）。
 */
export function socksConnect(proxy, destHost, destPort) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    socket.once("error", (err) => reject(new Error(`SOCKS 代理连接失败：${err.message}`)));

    const fail = (message) => {
      socket.destroy();
      reject(new Error(message));
    };

    socket.once("connect", async () => {
      try {
        const hasAuth = Boolean(proxy.username || proxy.password);
        // ① 方法协商：无鉴权 0x00 + 用户名密码 0x02
        socket.write(Buffer.from(hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
        let buf = await readAtLeast(socket, 2);
        if (buf[0] !== 0x05) return fail("SOCKS 代理协议版本异常");
        const method = buf[1];
        if (method === 0x02) {
          if (!hasAuth) return fail("SOCKS 代理要求用户名密码鉴权，但地址里没给");
          // ② 用户名密码子协商（RFC 1929）
          const u = Buffer.from(proxy.username, "utf8");
          const p = Buffer.from(proxy.password, "utf8");
          if (u.length > 255 || p.length > 255) return fail("SOCKS 鉴权用户名/密码过长");
          socket.write(Buffer.from([0x01, u.length, ...u, p.length, ...p]));
          buf = await readAtLeast(socket, 2);
          if (buf[1] !== 0x00) return fail("SOCKS 鉴权失败（用户名或密码错误）");
        } else if (method !== 0x00) {
          return fail("SOCKS 代理不接受无鉴权方式");
        }
        // ③ CONNECT：ATYP=0x03 域名（解析交给代理端）
        const hostBuf = Buffer.from(destHost, "utf8");
        if (hostBuf.length > 255) return fail("目标主机名过长");
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(destPort);
        socket.write(Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length, ...hostBuf, ...portBuf]));
        buf = await readAtLeast(socket, 4);
        if (buf[1] !== 0x00) {
          const reasons = {
            0x01: "SOCKS 代理通用失败",
            0x02: "SOCKS 代理不允许该连接（规则拒绝）",
            0x03: "SOCKS 代理无法解析目标网络",
            0x04: "SOCKS 代理不支持目标地址类型",
            0x05: "SOCKS 代理连接目标被拒",
            0x06: "SOCKS 代理 TTL 过期",
            0x07: "SOCKS 代理不支持该命令",
            0x08: "SOCKS 代理目标地址不可达",
          };
          return fail(reasons[buf[1]] || `SOCKS CONNECT 失败（code=${buf[1]}）`);
        }
        // ④ 消费剩余的 BND.ADDR/BND.PORT，把 socket 交还调用方
        const atyp = buf[3];
        let extra = 6; // 头 4 字节之外的固定部分：IPv4=4addr+2port，domain=1len+2port
        if (atyp === 0x01) extra = 4 + 2;
        else if (atyp === 0x03) extra = 1 + buf[4] + 2;
        else if (atyp === 0x04) extra = 16 + 2;
        const total = 4 + extra;
        const need = total - buf.length;
        if (need > 0) {
          const rest = await readAtLeast(socket, need);
          buf = Buffer.concat([buf, rest.subarray(0, need)]);
        } else if (buf.length > total) {
          socket.unshift(buf.subarray(total)); // 把多读的字节还回去（TLS ClientHello 可能紧跟）
        }
        resolve(socket);      } catch (err) {
        fail(err.message || "SOCKS 握手异常");
      }
    });
  });
}

/** 把 IncomingMessage 转成 Web ReadableStream（SSE 管道兼容）。 */
function bodyStream(res) {
  return Readable.toWeb(res);
}

/**
 * 经 SOCKS5 代理发起 HTTP(S) 请求，返回 WHATWG Response。
 * init 与 fetch 同形：{ method, headers, body, signal }。
 * proxyUrl：socks5://[user:pass@]host:port。
 */
export async function socksFetch(url, init = {}, proxyUrl) {
  const proxy = parseSocksProxy(proxyUrl);
  const target = new URL(url);
  const isHttps = target.protocol === "https:";
  if (!isHttps && target.protocol !== "http:") {
    throw new Error(`SOCKS 通道不支持 ${target.protocol} 目标`);
  }
  const destPort = Number(target.port) || (isHttps ? 443 : 80);
  const socket = await socksConnect(proxy, target.hostname, destPort);

  const doRequest = () =>
    new Promise((resolve, reject) => {
      const createConnection = isHttps
        ? () => tls.connect({ socket, servername: target.hostname })
        : () => socket;
      const mod = isHttps ? https : http;
      const headers = init.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : Array.isArray(init.headers)
          ? Object.fromEntries(init.headers)
          : { ...(init.headers || {}) };
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "host")) {
        headers.host = target.host;
      }
      const hasContentLength = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
      if (init.body != null && !hasContentLength) {
        headers["content-length"] = Buffer.byteLength(init.body);
      }
      const req = mod.request(target.href, {
        method: init.method || "GET",
        headers,
        createConnection,
        // 我方自己管超时（外层 AbortSignal.timeout 已负责）
      });
      req.on("error", reject);
      req.on("response", (res) => {
        const webBody = Readable.toWeb(res);
        resolve(
          new Response(webBody, {
            status: res.statusCode,
            statusText: res.statusMessage || "",
            headers: res.headers,
          })
        );
      });
      if (init.body != null) req.write(init.body);
      req.end();
    });

  // abort signal 桥接：外层超时中断时销毁隧道
  if (init.signal) {
    const promise = doRequest();
    const abort = () => socket.destroy();
    if (init.signal.aborted) {
      socket.destroy();
      throw new Error("The operation was aborted");
    }
    init.signal.addEventListener("abort", abort, { once: true });
    try {
      return await promise;
    } finally {
      init.signal.removeEventListener("abort", abort);
    }
  }
  return doRequest();
}
