import net from "node:net";
import tls from "node:tls";
import { randomBytes, createHash } from "node:crypto";
import { NoiseXX } from "./noise-xx.js";
import { socksConnect as socksConnectVia, parseSocksProxy } from "./socks.js";

/**
 * 最小 WebSocket 客户端（RFC6455，仅客户端 + 二进制帧）。
 *
 * ── 为什么不引 ws 包 ────────────────────────────────────────
 * 我们只需要「连上、发一个二进制帧、收一个帧」这点能力，引一个完整库不值得。
 * 而且这里要跑在 SOCKS 代理之上（走 Clash 中继出海），自写更容易接管 socket。
 *
 * 边界：只支持 ws:// 与 wss://、不支持的扩展一律忽略、不做分片重组之外的
 * 高级特性（Noise 帧都在单帧内，前端也是这么用的）。
 */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** 建 TCP（可选经 SOCKS5）→ TLS → WS 升级。 */
export async function wsConnect({ url, headers = {}, socks = null, timeoutMs = 20000 }) {
  const u = new URL(url);
  if (u.protocol !== "wss:" && u.protocol !== "ws:") throw new Error(`不支持的协议：${u.protocol}`);
  const host = u.hostname;
  const port = Number(u.port) || (u.protocol === "wss:" ? 443 : 80);

  // 1) 传输层
  let socket;
  if (socks) {
    // 复用 net/socks.js：它会把 CONNECT 应答里多读到的字节 unshift 回 socket。
    // 早期这里自写的读法每次吞掉多余字节，mihomo 同一包发出「应答+BND.ADDR」
    // 时会一直等不存在的后续字节，最终误报「SOCKS 握手超时」。
    socket = await socksConnectVia(parseSocksProxy(socks), host, port);
    if (u.protocol === "wss:") socket = await tlsWrap(socket, host, timeoutMs);
  } else if (u.protocol === "wss:") {
    socket = await tlsDirect(host, port, timeoutMs);
  } else {
    socket = await tcpDirect(host, port, timeoutMs);
  }

  // 2) WS 升级
  const key = randomBytes(16).toString("base64");
  const path = u.pathname + u.search;
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    "",
    "",
  ];
  socket.write(lines.join("\r\n"));

  const head = await readHttpHead(socket, timeoutMs);
  const status = Number((head.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
  if (status !== 101) {
    socket.destroy();
    const err = new Error(`WS 升级失败（HTTP ${status}）：${head.slice(0, 300)}`);
    err.status = status;
    throw err;
  }
  const accept = (head.match(/sec-websocket-accept:\s*(\S+)/i) || [])[1];
  const expect = createHash("sha1").update(key + WS_GUID).digest("base64");
  if (accept !== expect) {
    socket.destroy();
    throw new Error(`WS Accept 校验失败（期望 ${expect}，收到 ${accept}）`);
  }

  return new WsSocket(socket);
}

/** 已升级的 WS 连接：sendBinary / nextBinary。 */
export class WsSocket {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.pending = [];
    this.waiters = [];
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    socket.on("data", (d) => this.#onData(d));
    socket.on("close", () => this.#onClose());
    socket.on("error", () => this.#onClose());
  }

  #onClose() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w.reject(new Error("WS 已关闭"));
  }

  #onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    // 解析所有完整帧
    for (;;) {
      const frame = this.#parseFrame();
      if (!frame) break;
      if (frame.opcode === 0x8) {
        this.closed = true;
        this.#onClose();
        return;
      }
      if (frame.opcode === 0x9) {
        this.#sendFrame(0xa, frame.payload); // pong
        continue;
      }
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (frame.fin) this.#deliver(frame.payload);
        else {
          this.fragmentOpcode = frame.opcode;
          this.fragments = [frame.payload];
        }
      } else if (frame.opcode === 0x0 && this.fragmentOpcode) {
        this.fragments.push(frame.payload);
        if (frame.fin) {
          this.#deliver(Buffer.concat(this.fragments));
          this.fragments = [];
          this.fragmentOpcode = 0;
        }
      }
    }
  }

  #deliver(payload) {
    const w = this.waiters.shift();
    if (w) w.resolve(payload);
    else this.pending.push(payload);
  }

  #parseFrame() {
    if (this.buf.length < 2) return null;
    const b0 = this.buf[0];
    const b1 = this.buf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (this.buf.length < 4) return null;
      len = this.buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (this.buf.length < 10) return null;
      const big = this.buf.readBigUInt64BE(2);
      if (big > 64n * 1024n * 1024n) throw new Error("WS 帧过大");
      len = Number(big);
      off = 10;
    }
    let maskKey = null;
    if (masked) {
      if (this.buf.length < off + 4) return null;
      maskKey = this.buf.subarray(off, off + 4);
      off += 4;
    }
    if (this.buf.length < off + len) return null;
    let payload = Buffer.from(this.buf.subarray(off, off + len));
    if (maskKey) for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
    this.buf = this.buf.subarray(off + len);
    return { opcode, payload, fin: (b0 & 0x80) !== 0 };
  }

  #sendFrame(opcode, payload) {
    const data = Buffer.from(payload || []);
    const len = data.length;
    let header;
    const maskKey = randomBytes(4);
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode; // FIN + opcode
    const masked = Buffer.from(data);
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= maskKey[i % 4];
    this.socket.write(Buffer.concat([header, maskKey, masked]));
  }

  sendBinary(payload) {
    if (this.closed) throw new Error("WS 已关闭");
    this.#sendFrame(0x2, payload);
  }

  /** 等下一个二进制帧（已有缓冲则立即返回）。 */
  nextBinary(timeoutMs = 20000) {
    if (this.pending.length) return Promise.resolve(this.pending.shift());
    if (this.closed) return Promise.reject(new Error("WS 已关闭"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`等待 WS 帧超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.waiters.push({ resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, timer });
    });
  }

  close() {
    try {
      this.#sendFrame(0x8, Buffer.alloc(0));
    } catch {
      // ignore
    }
    this.socket.destroy();
    this.closed = true;
  }
}

/* ------------------------------ 传输层 ------------------------------ */

function tcpDirect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const timer = setTimeout(() => { s.destroy(); reject(new Error("TCP 连接超时")); }, timeoutMs);
    s.once("connect", () => { clearTimeout(timer); resolve(s); });
    s.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function tlsDirect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, servername: host });
    const timer = setTimeout(() => { s.destroy(); reject(new Error("TLS 连接超时")); }, timeoutMs);
    s.once("secureConnect", () => { clearTimeout(timer); resolve(s); });
    s.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

/**
 * 经 SOCKS5 连到目标（域名交给对端解析，等同 socks5h）。
 *
 * 复用 net/socks.js 的 socksConnect：它会把 CONNECT 应答里多读到的字节
 * unshift 回 socket，TLS ClientHello 紧跟应答到达时不会丢包。这里早期自写的
 * 版本每次读都吞掉多余字节，mihomo 同一个包发出「应答+BND.ADDR」时就会一直
 * 等不存在的后续字节，最终报「SOCKS 握手超时」。
 */
async function socksConnect(proxy, host, port) {
  return socksConnectVia(parseSocksProxy(proxy), host, port);
}

function tlsWrap(socket, servername, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket, servername });
    const timer = setTimeout(() => { s.destroy(); reject(new Error("TLS 握手超时")); }, timeoutMs);
    s.once("secureConnect", () => { clearTimeout(timer); resolve(s); });
    s.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

/** 读到 \r\n\r\n 为止。 */
function readHttpHead(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.removeListener("data", onData); socket.destroy(); reject(new Error("等 HTTP 响应头超时")); }, timeoutMs);
    function onData(d) {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx >= 0) {
        clearTimeout(timer);
        socket.removeListener("data", onData);
        const head = buf.subarray(0, idx).toString("latin1");
        const rest = buf.subarray(idx + 4);
        if (rest.length) socket.unshift(rest);
        resolve(head);
      }
    }
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

/**
 * 连 Noise 网关并完成 XX 握手。
 *
 * @param {object} opts
 * @param {string} opts.url     wss://hatch.metaaivm.com/v1/noise?vm_id=...
 * @param {object} [opts.headers]  额外头（Cookie 等）
 * @param {string} [opts.socks]    socks5://127.0.0.1:port
 * @param {Uint8Array} [opts.payload]  msg1 payload（通常是 endorsement token 等）
 */
export async function openNoiseChannel({ url, headers = {}, socks = null, payload = new Uint8Array(0), timeoutMs = 25000 }) {
  const ws = await wsConnect({ url, headers, socks, timeoutMs });
  const noise = new NoiseXX();
  noise.initialize();
  const m1 = noise.writeMessage1(payload);
  ws.sendBinary(m1);
  const m2 = await ws.nextBinary(timeoutMs);
  noise.readMessage2(new Uint8Array(m2));
  const m3 = noise.writeMessage3();
  ws.sendBinary(m3);
  const [send, recv] = noise.split();
  return { ws, noise, send, recv, handshakeHash: noise.ss.handshakeHash() };
}
