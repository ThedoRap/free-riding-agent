/**
 * Amazon Quick 会话与回合执行（WS 二进制帧通道）。
 *
 * ── 移植来源
 *   参考实现 quick2api internal/quick/client.go（拨号 :984-1019、读循环 :1187-1356、
 *   事件分派 :1358-1398、保活 :1123-1153、StreamTurn :259-470）以及 staging.go 的
 *   错误帧归一 :544-641。行号只标出处，本文件的结构与参考实现不同（Go 用 goroutine
 *   + channel，这里用一条读循环 + 回调）。
 *
 * ── 一条请求 = 一条 WS 会话 + 一条 thread 的分段回合
 *   ① 拨 wss://<tenant host>/streaming/quickwork-chat-bidirectional-stream
 *        ?surfaceType=<surface>&workingSessionId=<uuid>
 *      握手头只有 Authorization: Bearer <access_token>（client.go:989-1005）。
 *   ② 发 {"type":"session_connect","payload":{"surfaceType":...}}（:1049-1054），
 *      等 `connected` 帧（25s 超时，:1068-1070）；payload.user 带 email/name/
 *      aws_account_id/external_id（:1418-1432）。
 *   ③ 规划分段（amazonquick-staging.js::planTurnFrames，staging.go:90-404）：
 *      放得下就 1 段；放不下就在**同一 thread_id** 上依次发 part 1..N，前 N-1 段
 *      只要求模型回 OK（stagingSystemDirective + effort=low），末段带 finalCP
 *      与请求的 effort（client.go:413-437）。
 *   ④ 非末段的事件（含 turn_usage）内部吞掉，只有 error / guardrail_blocked /
 *      usage_blocked / rate_limited 透出并终止；session_delete 只在最后发一次
 *      （client.go:298-308 的 defer 语义）。
 *
 * ── 为什么自己实现 WS 客户端（而不是用 ws 包）
 *   账号绑了中继时必须经中继出网。HTTP 中继只能转发一次性 HTTP 请求，转发不了
 *   WS 升级；只有 SOCKS5 中继能承载长连接。ws 包的 socket 由它自己建立，无法
 *   注入「经 SOCKS 的 TCP」。所以这里沿用 net/noise-ws.js 的做法（自建 socket →
 *   TLS → WS 升级），但把出网方式显式解析成「直连 / SOCKS 隧道」两种，并且：
 *     · 账号没绑中继 → 直连（与 ws 包默认路径等价：TLS + SNI + 证书校验）
 *     · 账号绑了 SOCKS 中继 → 经该中继 CONNECT 后 TLS
 *     · 账号绑了 HTTP 中继 → **如实报错**（见 resolveWsTransport）。静默改直连会
 *       让上游看到两个出口 IP（风控特征，与 monkeycode 强制直连同一理由，见
 *       gateway/upstream.js 的 RELAY_UNSUPPORTED_PROVIDERS 注释）。
 *   本模块**不**自行 getRelay 决定聊天出网 —— 那会形成第三套中继语义
 *   （gateway/grok.js:45 记的教训）。WS 出网只看账号自身的 relayId。
 *
 * ── 与参考实现的一处结构差异（如实记录）
 *   参考实现按账号常驻复用连接（Manager.conns），本批每次请求新建、结束即关。
 *   常驻复用要求连接池、失效判定、跨请求线程隔离，属于后续批次；本批每条请求
 *   自带 session_delete，连接不残留。
 */

import net from "node:net";
import tls from "node:tls";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { logInfo, logWarn } from "./logbuf.js";
import { getRelay } from "../store/relays-store.js";
import { isSocksRelay } from "../relays/client.js";
import { parseSocksProxy, socksConnect } from "../net/socks.js";
// WS 目标校验与 HTTP 出站共用同一份判定（见 dialQuickSocket 注释）。
import { checkOutboundUrl, assertResolvedPublicHost } from "../net/safe-fetch.js";
import {
  EventStreamDecoder,
  encodeAIDPFrame,
  decodeAIDPEvent,
  frameErrorString,
} from "./amazonquick-eventstream.js";
import {
  MaxInnerUserMessageBytes,
  planTurnFrames,
} from "./amazonquick-staging.js";

/** 参考 client.go:992 的路径；默认 surfaceType 见 client.go:108-110 与 login.go。 */
export const QUICK_WS_PATH = "/streaming/quickwork-chat-bidirectional-stream";
export const DEFAULT_SURFACE_TYPE = "QUICK_WORK_DESKTOP_WINDOWS";

/** 常量照参考实现（client.go / config.go 的默认值）。 */
const HANDSHAKE_TIMEOUT_MS = 25_000;        // client.go:996 HandshakeTimeout
const CONNECTED_TIMEOUT_MS = 25_000;        // client.go:1068
const PING_INTERVAL_MS = 25_000;            // client.go:1124 ticker
const READ_IDLE_TIMEOUT_MS = 120_000;       // client.go:1203 SetReadDeadline
const READ_LIMIT_BYTES = 16 * 1024 * 1024;  // client.go:1020 SetReadLimit
const COMPLETE_DRAIN_MS = 800;              // client.go:456 drainTimer
/** 整体请求超时（config.go RequestTimeoutSec 默认 600）。 */
export const REQUEST_TIMEOUT_MS = 600_000;

/* ══════════════════════════════════════════════════════════════
 * 错误帧归一（纯函数）
 * ══════════════════════════════════════════════════════════════ */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncate(s, max) {
  const str = String(s == null ? "" : s);
  return str.length <= max ? str : `${str.slice(0, max)}...`;
}

/** 参考 staging.go:502-523 的 strField（同语义：字符串 trim 非空才算，对象取内层 message/error/detail/reason）。 */
function strField(m, ...keys) {
  if (!isPlainObject(m)) return "";
  for (const key of keys) {
    const v = m[key];
    if (v === undefined || v === null) continue;
    if (typeof v === "string") {
      if (v.trim()) return v.trim();
    } else if (isPlainObject(v)) {
      const inner = strField(v, "message", "error", "detail", "reason");
      if (inner) return inner;
    }
  }
  return "";
}

function intField(m, key) {
  if (!isPlainObject(m)) return 0;
  const n = Number(m[key]);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/** 参考 staging.go:525-535：只有真正的 bool 才算「有值」。 */
function boolField(m, key) {
  if (!isPlainObject(m)) return { value: false, present: false };
  const v = m[key];
  return typeof v === "boolean" ? { value: v, present: true } : { value: false, present: false };
}

/**
 * Quick 错误帧归一（参考 staging.go:544-641，逐字）。
 *
 * @param {Buffer|string} rawJson 顶层帧 JSON（`type:"error"`）
 * @param {object|null} payloadMap 已解析的 payload 子对象（可能为 null）
 * @returns {{event:object, ignore:boolean, failedFrame:string, summary:string}}
 *   event.kind ∈ error / usage_blocked / rate_limited / guardrail_blocked
 */
export function parseQuickErrorEvent(rawJson, payloadMap) {
  let rawMap = null;
  try {
    rawMap = JSON.parse(Buffer.isBuffer(rawJson) ? rawJson.toString("utf8") : String(rawJson || ""));
  } catch {
    rawMap = null;
  }

  let op = strField(payloadMap, "operation");
  if (!op) op = strField(rawMap, "operation");
  let failedFrame = strField(payloadMap, "failed_frame_type");
  if (!failedFrame) failedFrame = strField(rawMap, "failed_frame_type");

  let msg = strField(payloadMap, "message", "error", "detail", "reason", "errorMessage");
  if (!msg) msg = strField(rawMap, "message", "error", "detail", "reason", "errorMessage");
  let code = strField(payloadMap, "error_code", "code", "error_type");
  if (!code) code = strField(rawMap, "error_code", "code", "error_type");
  let statusCode = intField(payloadMap, "status_code");
  if (statusCode === 0) statusCode = intField(rawMap, "status_code");

  let retryableField = boolField(payloadMap, "retryable");
  if (!retryableField.present) retryableField = boolField(rawMap, "retryable");

  // 后台 session_delete 失败（例如删一个从未开始的会话）不能把回合判死。
  if (op === "session_delete" || failedFrame === "session_delete"
    || msg.toLowerCase().startsWith("error deleting session:")) {
    return {
      event: {},
      ignore: true,
      failedFrame,
      summary: `op=${op} code=${code} msg=${JSON.stringify(truncate(msg, 160))}`,
    };
  }

  if (!msg) {
    msg = code
      ? `Upstream Quick error (${code})`
      : `Unknown upstream Quick error: ${truncate(String(rawJson || "").trim(), 240)}`;
  }

  let kind = "error";
  let normCode = code;
  let retryable = false;
  const lowerCode = code.toLowerCase();
  const lowerAll = `${code} ${msg}`.toLowerCase();
  if (lowerCode === "usage_limit" || lowerCode === "usage_blocked"
    || (lowerAll.includes("usage") && lowerAll.includes("limit"))) {
    kind = "usage_blocked";
    if (!normCode) normCode = "usage_blocked";
  } else if (lowerCode === "throttled" || lowerCode === "throttlingexception"
    || lowerCode === "rate_limited" || statusCode === 429
    || lowerAll.includes("rate_limit") || lowerAll.includes("throttl")) {
    kind = "rate_limited";
    if (!normCode) normCode = "rate_limited";
  } else if (lowerCode === "content_filtered" || lowerCode === "guardrail_blocked") {
    kind = "guardrail_blocked";
    if (!normCode) normCode = "content_filtered";
  } else if (lowerCode === "auth_error" || lowerCode === "unauthorized_key"
    || msg.includes("AWS authentication failed") || msg.includes("ExpiredToken")
    || msg.includes("UnauthorizedAccess") || msg.includes("AccessDenied")) {
    normCode = "auth_error";
  } else if (lowerCode === "context_overflow") {
    normCode = "context_overflow";
  } else if (lowerCode === "frametoolarge") {
    normCode = "frame_too_large";
  } else if (lowerCode === "internalfailure" || lowerCode === "session_stale"
    || msg.toLowerCase().includes("failed to deliver message")) {
    if (!normCode) normCode = "delivery_failure";
    retryable = true;
  } else if (lowerCode === "service_overloaded" || lowerCode === "service_error"
    || lowerCode === "stream_interrupted" || lowerCode === "buffered_stream_exhausted"
    || lowerCode === "timeout" || statusCode === 503) {
    retryable = true;
  }
  if (retryableField.present) retryable = retryableField.value;

  return {
    event: { kind, errorCode: normCode, errorMsg: msg, retryable, failedFrame },
    ignore: false,
    failedFrame,
    summary: `code=${normCode} retryable=${retryable} failed_frame=${failedFrame} status=${statusCode} msg=${JSON.stringify(truncate(msg, 240))}`,
  };
}

/* ══════════════════════════════════════════════════════════════
 * 出网通道解析
 * ══════════════════════════════════════════════════════════════ */

/** 传输层不可用（区别于上游业务错误）：chat 层翻成 502 + 明确文案。 */
export class WsTransportError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = "WsTransportError";
    this.relayId = extra.relayId || null;
  }
}

/**
 * 解析本次 WS 的出网方式（直连 / SOCKS 隧道 / 不可用）。
 *
 * HTTP 中继（vps / Cloudflare / Vercel / Deno）只转发一次性 HTTP 请求，
 * 撑不起 WS 升级；只有 SOCKS5 中继能承载长连接。
 *
 * 中继记录不可读 / 已停用 / 是演示数据（mock:true）时按「未绑定」处理并直连，
 * 与 gateway/upstream.js::resolveAccountRelay 的 mock 过滤同口径。
 *
 * @param {object|null} account
 * @returns {Promise<{socks:string|null, relayId:string|null}>}
 * @throws {WsTransportError} 账号绑了 HTTP 中继
 */
export async function resolveWsTransport(account) {
  const relayId = String(account?.relayId || "").trim();
  if (!relayId) return { socks: null, relayId: null };
  let relay = null;
  try {
    relay = await getRelay(relayId);
  } catch {
    relay = null;
  }
  if (!relay || relay.enabled === false || relay.mock === true) {
    return { socks: null, relayId: null };
  }
  if (!isSocksRelay(relay)) {
    throw new WsTransportError(
      `Amazon Quick 的对话是 WebSocket 长连接，账号绑定的中继「${relay.name || relay.id || relay.url}」`
      + "是 HTTP 中继、无法转发 WS 升级。请为该账号改绑 SOCKS5 中继，或取消中继绑定。",
      { relayId: relay.id || relayId },
    );
  }
  return { socks: relay.url, relayId: relay.id || relayId };
}

/* ══════════════════════════════════════════════════════════════
 * 传输层
 * ══════════════════════════════════════════════════════════════ */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** tenant_url / 裸 host → { host, port, secure }。 */
export function quickWsTarget(tenantUrl) {
  const raw = String(tenantUrl || "").trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = parsed.hostname;
  if (!host) return null;
  const plain = parsed.protocol === "http:" || parsed.protocol === "ws:";
  return {
    host,
    hostHeader: parsed.host,                       // 参考 client.go:992 用 parsed.Host（含端口）
    port: Number(parsed.port) || (plain ? 80 : 443),
    secure: !plain,
  };
}

function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`WS 连接超时（${host}:${port}）`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function tlsHandshake(socket, servername, timeoutMs) {
  return new Promise((resolve, reject) => {
    const secured = tls.connect({ socket, servername });
    const timer = setTimeout(() => {
      secured.destroy();
      reject(new Error("WS TLS 握手超时"));
    }, timeoutMs);
    secured.once("secureConnect", () => {
      clearTimeout(timer);
      resolve(secured);
    });
    secured.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** 等 WS 升级应答头；返回 { head, rest }。 */
function readWsHandshake(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.removeListener("data", onData);
      socket.destroy();
      reject(new Error(`Amazon Quick WS 握手超时（${timeoutMs}ms）`));
    }, timeoutMs);
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) {
        if (buf.length > 64 * 1024) {
          clearTimeout(timer);
          socket.removeListener("data", onData);
          socket.destroy();
          reject(new Error("Amazon Quick WS 握手响应头异常（超过 64KB）"));
        }
        return;
      }
      clearTimeout(timer);
      socket.removeListener("data", onData);
      resolve({ head: buf.subarray(0, idx).toString("latin1"), rest: buf.subarray(idx + 4) });
    }
    socket.on("data", onData);
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * 已升级的 WS 连接：二进制帧收发 + 读空闲超时 + 读上限。
 *
 * 与 net/noise-ws.js 的 WsSocket 同一套帧语义；多了三件事：
 *   · 单帧/累计读上限 16MB（参考 client.go:1020）
 *   · nextBinary 的超时即「上游静默」（参考 :1203 的读截止）
 *   · WS ping 由上层显式驱动（参考 pingLoop 的 PingMessage）
 */
export class QuickWsSocket {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.closedReason = "";
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.onClose = null;
    this.onPong = null;
    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("close", () => this.#fail("ws_closed"));
    socket.on("error", (err) => this.#fail(err?.message || "ws_error"));
  }

  #fail(reason) {
    if (this.closed) return;
    this.closed = true;
    this.closedReason = String(reason || "ws_closed");
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`Amazon Quick WS 已关闭：${this.closedReason}`));
    try { this.onClose?.(this.closedReason); } catch { /* 回调异常不该影响关闭流程 */ }
    try { this.socket.destroy(); } catch { /* 已销毁 */ }
  }

  #onData(chunk) {
    if (this.closed) return;
    if (this.buf.length + chunk.length > READ_LIMIT_BYTES) {
      this.#fail("message_too_large");
      return;
    }
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const frame = this.#parseFrame();
      if (!frame) break;
      // RSV1/2/3 非零：本协议不协商任何扩展，置位即违反 RFC 6455 §5.2。
      // 参考实现用 gorilla/websocket，它默认拒绝带扩展位的帧（不握手就没有扩展）。
      if (frame.rsv !== 0) {
        this.#fail(`protocol_error_rsv_${frame.rsv}`);
        return;
      }
      // 控制帧（close/ping/pong）长度上限 125（RFC 6455 §5.5）。参考实现的
      // gorilla 在读帧层直接判协议错误；这里同样拒绝，避免被超大控制帧拖住。
      if (frame.opcode >= 0x8 && frame.payload.length > 125) {
        this.#fail("protocol_error_control_frame_too_long");
        return;
      }
      if (frame.opcode === 0x8) {
        this.#fail("peer_close");
        return;
      }
      if (frame.opcode === 0x9) {
        this.#sendFrame(0xa, frame.payload);
        continue;
      }
      if (frame.opcode === 0xa) {
        try { this.onPong?.(); } catch { /* 回调异常不打断读循环 */ }
        continue;
      }
      // ★ 非二进制帧一律忽略（参考 client.go:1212 `if mt != BinaryMessage || len(data)==0 { continue }`）。
      //   上游不会发文本帧；把文本帧当事件解会污染事件流，而报错关连接又会把
      //   一次可忽略的杂帧升级成断流。参考实现的选择就是忽略 —— 这里逐字对齐。
      //   分片由「首帧 opcode 2 + 后续 opcode 0」组成；文本分片的续帧同样忽略。
      if (frame.opcode === 0x1) {
        // 文本帧（含它的续帧）：整条丢弃
        this.fragmentOpcode = frame.fin ? 0 : 0xf1;   // 0xf1 = 「正在丢弃文本分片」哨兵
        this.fragments = [];
        continue;
      }
      if (frame.opcode === 0x2) {
        if (frame.fin) this.#deliver(frame.payload);
        else {
          this.fragmentOpcode = 0x2;
          this.fragments = [frame.payload];
        }
        continue;
      }
      if (frame.opcode === 0x0) {
        if (this.fragmentOpcode === 0xf1) {
          // 丢弃中的文本分片续帧
          if (frame.fin) this.fragmentOpcode = 0;
          continue;
        }
        if (this.fragmentOpcode !== 0x2) continue;    // 无主的续帧：忽略
        this.fragments.push(frame.payload);
        if (frame.fin) {
          this.#deliver(Buffer.concat(this.fragments));
          this.fragments = [];
          this.fragmentOpcode = 0;
        }
        continue;
      }
      // 其它保留 opcode：忽略
      continue;
    }
  }

  #deliver(payload) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(payload);
    else this.queue.push(payload);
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
      if (big > BigInt(READ_LIMIT_BYTES)) {
        this.#fail("message_too_large");
        return null;
      }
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
    const payload = Buffer.from(this.buf.subarray(off, off + len));
    if (maskKey) for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
    this.buf = this.buf.subarray(off + len);
    // rsv = 高 3 位（0x70）。本协议不协商扩展，非零即协议错误（见 #onData）。
    return { opcode, payload, fin: (b0 & 0x80) !== 0, rsv: b0 & 0x70 };
  }

  #sendFrame(opcode, payload) {
    if (this.closed) throw new Error("Amazon Quick WS 已关闭");
    const data = Buffer.from(payload || []);
    const maskKey = randomBytes(4);
    let header;
    if (data.length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | data.length;
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.from(data);
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= maskKey[i % 4];
    this.socket.write(Buffer.concat([header, maskKey, masked]));
  }

  sendBinary(payload) {
    this.#sendFrame(0x2, payload);
  }

  /** WS ping（参考 client.go:1136 WriteMessage(PingMessage)）。 */
  ping() {
    this.#sendFrame(0x9, Buffer.alloc(0));
  }

  /** 取一帧；已有缓冲立即返回。超时 = 上游静默（参考 client.go:1203 的读截止语义）。 */
  nextBinary(timeoutMs = READ_IDLE_TIMEOUT_MS) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.reject(new Error(`Amazon Quick WS 已关闭：${this.closedReason}`));
    return new Promise((resolve, reject) => {
      const waiter = {};
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Amazon Quick 上游 ${timeoutMs}ms 无任何事件`));
      }, timeoutMs);
      waiter.resolve = (value) => { clearTimeout(timer); resolve(value); };
      waiter.reject = (err) => { clearTimeout(timer); reject(err); };
      this.waiters.push(waiter);
    });
  }

  close() {
    if (this.closed) return;
    try { this.#sendFrame(0x8, Buffer.alloc(0)); } catch { /* 已关闭 */ }
    this.closed = true;
    this.closedReason = "local_close";
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error("Amazon Quick WS 已关闭：local_close"));
    try { this.socket.destroy(); } catch { /* 已销毁 */ }
  }
}

/**
 * 非 101 响应：把响应体也读出来（有界）。
 *
 * 只读 header 是不够的：401/403 时上游把原因写在 body 里（例如
 * `{"message":"The security token included in the request is expired"}`），
 * 只回「HTTP 403」会让面板与日志都失去判据。参考实现的 gorilla 客户端返回
 * resp，调用方（client.go:1008-1018）同样能读到 body —— 这里对齐。
 *
 * 读取策略：有 content-length 就按它读（上限 32KB）；否则读到对端关闭或
 * 300ms 静默为止。任何情况下都不抛错（读不到 body 不该掩盖状态码）。
 */
function readErrorBody(socket, rest, head) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = rest ? rest.length : 0;
    if (rest && rest.length) chunks.push(Buffer.from(rest));
    const lenMatch = /content-length:\s*(\d+)/i.exec(head);
    const want = lenMatch ? Math.min(Number(lenMatch[1]) || 0, 32 * 1024) : 0;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("end", done);
      resolve(Buffer.concat(chunks).subarray(0, 32 * 1024).toString("utf8"));
    };
    const onData = (chunk) => {
      if (total >= 32 * 1024) { done(); return; }
      chunks.push(chunk);
      total += chunk.length;
      if (want && total >= want) done();
    };
    // 静默 300ms 也收手：不依赖对端一定 close
    const timer = setTimeout(done, 300);
    if (typeof timer.unref === "function") timer.unref();
    if (want && total >= want) { done(); return; }
    socket.on("data", onData);
    socket.once("end", done);
  });
}

/**
 * 拨一条 WS 连接（参考 client.go:984-1019）。
 *
 * ★ scheme 取自 tenant_url：https（生产形态）→ TLS；http → 明文（只用于本机
 *   测试服务）。参考实现写死 wss:// + parsed.Host，两者对生产 tenant_url 等价。
 *
 * ★ 出站目标校验（2026-11-24 第 1 批审查 P2）
 *   本模块自己建 TCP / SOCKS 连接，绕过了 net/safe-fetch.js 那条唯一出站判定。
 *   后果：一个 tenantUrl 被改成 `http://169.254.169.254/...` 或
 *   `https://127.0.0.1:8443` 的账号就能让网关去连内网 / 云元数据服务（SSRF），
 *   而 HTTP 路径早已被 safe-fetch 挡住 —— 两种出网通道的防线不一致。
 *   这里在**拨号之前**用同一个 checkOutboundUrl 判定（同一份私网/环回/保留段
 *   清单），直连与 SOCKS 两条路径都过闸。测试进程（NODE_ENV=test）放行本地
 *   mock，与 safe-fetch 的旁路条件完全一致。
 *
 * ★ 直连路径的「解析后校验」（2026-11-24 第 2 批审查 P2）
 *   checkOutboundUrl 只判 URL 层的 IP 字面量 / localhost；公网域名是否安全取决于
 *   **解析结果**。直连路径的域名解析由本机完成，被 DNS 污染（或本机 fake-ip 配置）
 *   解析到内网 / 保留地址时可绕过 URL 层判定。这里照 safeFetch 的做法再验一次：
 *   解析在本机发生时（直连路径）且 NODE_ENV !== "test" 时，复用
 *   net/safe-fetch.js::assertResolvedPublicHost 的同一份判定；NODE_ENV=test 的
 *   豁免与 safeFetch 完全一致（同一条件，不是另一套）。
 *   ★ 残余面（如实记录）：SOCKS 路径的域名解析发生在中继一侧，本机只把域名交给
 *   中继，解析结果本地无从校验 —— 这条路径只能靠 URL 层判定，解析后的内网目标
 *   不在本机的防线之内（与 relayFetch 对 CONNECT 目标的行为相同）。
 *
 * @param {(host:string, opts:object)=>Promise<Array<{family:number,address:string}>>} [lookupFn]
 *   单测注入的 DNS 解析（fake-ip 环境无法用真实解析验证「解析到私网」这一支）
 * @param {(host:string, port:number, timeoutMs:number)=>Promise<net.Socket>} [connectFn]
 *   单测注入的直连 TCP 实现（同 openSocket 的显式注入缝；生产调用方不传，
 *   默认即本文件的 tcpConnect）。只覆盖直连分支，SOCKS 仍走 socksConnect。
 *   用途：校验通过后必然拨号，单测要证明「进了拨号阶段」而不产生真实外连。
 * @returns {Promise<QuickWsSocket>}
 */
export async function dialQuickSocket({
  tenantUrl,
  accessToken,
  surfaceType,
  socks = null,
  lookupFn = null,
  connectFn = tcpConnect,
}) {
  const target = quickWsTarget(tenantUrl);
  if (!target) throw new Error("该 Amazon Quick 账号缺少可用的 tenant_url");
  // 校验用 tenantUrl 的原始 scheme（http/https）；WS 目标判定只看 host 与协议族，
  // 与 safe-fetch 对 http(s) 的判定口径一致。
  const checkScheme = target.secure ? "https" : "http";
  const check = checkOutboundUrl(`${checkScheme}://${target.hostHeader}/`, { allowPrivateBypass: true });
  if (!check.ok) {
    throw new Error(`Amazon Quick tenant_url 不允许出站：${check.reason}（host=${target.host}）`);
  }
  if (!socks && process.env.NODE_ENV !== "test") {
    // 直连路径：域名由本机解析 → 拨号前再验一次解析结果（见函数头）。
    // 注入 lookupFn 仅用于单测；不传时 assertResolvedPublicHost 用 node:dns 的真实 lookup。
    try {
      await assertResolvedPublicHost(
        `${checkScheme}://${target.hostHeader}/`,
        lookupFn ? { lookupFn } : {},
      );
    } catch (err) {
      throw new Error(`Amazon Quick tenant_url 解析结果不允许出站：${err.message}（host=${target.host}）`);
    }
  }
  const query = new URLSearchParams({ surfaceType, workingSessionId: randomUUID() });
  const pathAndQuery = `${QUICK_WS_PATH}?${query.toString()}`;

  let socket;
  if (socks) {
    socket = await socksConnect(parseSocksProxy(socks), target.host, target.port);
  } else {
    socket = await connectFn(target.host, target.port, HANDSHAKE_TIMEOUT_MS);
  }
  if (target.secure) socket = await tlsHandshake(socket, target.host, HANDSHAKE_TIMEOUT_MS);

  const key = randomBytes(16).toString("base64");
  socket.write([
    `GET ${pathAndQuery} HTTP/1.1`,
    `Host: ${target.hostHeader}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    // 参考 client.go:1004-1005：握手头只有 Authorization
    `Authorization: Bearer ${accessToken}`,
    "",
    "",
  ].join("\r\n"));

  const { head, rest } = await readWsHandshake(socket, HANDSHAKE_TIMEOUT_MS);
  const status = Number((head.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
  if (status !== 101) {
    // 先把响应体读出来再销毁（否则 body 永远看不到，只剩状态码）
    const bodyText = await readErrorBody(socket, rest, head);
    try { socket.destroy(); } catch { /* 已销毁 */ }
    const detail = bodyText && bodyText.trim() ? `${head.slice(0, 300)} ${bodyText.trim().slice(0, 500)}` : head.slice(0, 300);
    const err = new Error(`Amazon Quick WS 握手被拒（HTTP ${status}）：${detail}`);
    err.status = status;
    err.body = bodyText.trim().slice(0, 500);
    throw err;
  }
  const accept = (head.match(/sec-websocket-accept:\s*(\S+)/i) || [])[1];
  const expected = createHash("sha1").update(key + WS_GUID).digest("base64");
  if (accept !== expected) {
    try { socket.destroy(); } catch { /* 已销毁 */ }
    throw new Error(`Amazon Quick WS Accept 校验失败（期望 ${expected}，收到 ${accept}）`);
  }
  const ws = new QuickWsSocket(socket);
  if (rest.length) socket.unshift(rest);
  return ws;
}

/* ══════════════════════════════════════════════════════════════
 * 身份回填
 * ══════════════════════════════════════════════════════════════ */

/**
 * connected 帧 payload.user → 身份（参考 client.go:1418-1447，逐字）。
 * external_id 为空时回落 sub。
 */
export function parseConnectedUserProfile(rawPayload) {
  const empty = { email: "", displayName: "", awsAccountId: "", externalId: "" };
  if (!isPlainObject(rawPayload)) return empty;
  const user = rawPayload.user;
  if (!isPlainObject(user)) return empty;
  const trimmed = (v) => String(v == null ? "" : v).trim();
  const email = trimmed(user.email);
  let displayName = trimmed(user.name);
  if (!displayName) displayName = `${trimmed(user.first_name)} ${trimmed(user.last_name)}`.trim();
  const awsAccountId = trimmed(user.aws_account_id);
  let externalId = trimmed(user.external_id);
  if (!externalId) externalId = trimmed(user.sub);
  return { email, displayName, awsAccountId, externalId };
}

/* ══════════════════════════════════════════════════════════════
 * 消息帧与 usage
 * ══════════════════════════════════════════════════════════════ */

/**
 * user_message 帧（参考 staging.go:47-74，字段名与取值逐字）。
 * custom_prompt 为空时发 null（不是省略、不是空串）。
 * attachments 非空（数组且 length > 0）时才放进 payload（参考 staging.go:67-69）；
 * 附件元数据（Q5 图片走 gateway/amazonquick-attachments.js 的三步投递后得到的
 * path / attachmentId / contentSha256）原样透传。
 */
export function buildUserMessageFrame({
  threadId, surfaceType, agentMode, thinkingEffort, customPrompt, text, attachments = null,
}) {
  const payload = {
    traceId: randomUUID(),
    text,
    message_id: randomUUID(),
    thread_id: threadId,
    agent_mode: agentMode,
    thinking_effort: thinkingEffort,
    auto_routing: false,
    web_search_enabled: false,
    chat_agent_id: null,
    user_timezone: "UTC",
    user_locale: "en-US",
    surfaceType,
    custom_prompt: customPrompt ? customPrompt : null,
  };
  if (Array.isArray(attachments) && attachments.length > 0) payload.attachments = attachments;
  return { type: "user_message", payload };
}

/** turn_usage 字段（参考 client.go:64-75，逐字）。 */
export function normalizeTurnUsage(payload) {
  const num = (key) => {
    const n = Number(payload?.[key]);
    return Number.isFinite(n) ? n : 0;
  };
  const str = (key) => (typeof payload?.[key] === "string" ? payload[key] : "");
  return {
    input_tokens: num("input_tokens"),
    output_tokens: num("output_tokens"),
    cache_read_tokens: num("cache_read_tokens"),
    cache_write_tokens: num("cache_write_tokens"),
    total_tokens: num("total_tokens"),
    model: str("model"),
    resolved_model_id: str("resolved_model_id"),
    served_model_id: str("served_model_id"),
    cost_usd: Number(payload?.cost_usd) || 0,
    context_window: num("context_window"),
  };
}

function makeEvent(kind, extra = {}) {
  return { kind, text: "", usage: null, errorCode: "", errorMsg: "", retryable: false, failedFrame: "", toolName: "", ...extra };
}

/** 回合超时事件（文案带实际生效的预算，分段回合下是剩余预算）。 */
function quickTimeoutEvent(timeoutMs) {
  return makeEvent("error", {
    errorCode: "stream_idle_timeout",
    errorMsg: `Amazon Quick 回合超时（${timeoutMs / 1000}s 未完成）`,
    retryable: true,
  });
}

/* ══════════════════════════════════════════════════════════════
 * 会话
 * ══════════════════════════════════════════════════════════════ */

/**
 * 打开一条会话：拨号 → session_connect → 等 connected（25s）。
 *
 * @param {object} p
 * @param {string} p.tenantUrl
 * @param {string} p.accessToken
 * @param {string} [p.surfaceType]
 * @param {object|null} [p.account] 本仓账号记录（只读 relayId）
 * @param {(profile:object)=>void} [p.onIdentity] connected 帧带回身份时回调
 * @param {(ev:object)=>void} [p.onEvent] 归一事件回调（增量 / usage / complete / 错误）
 * @param {AbortSignal} [p.signal]
 * @param {(args:object)=>Promise<object>} [p.openSocket] 可注入的拨号实现（单测用假上游）
 * @returns {Promise<{send:(frame:object)=>void, close:()=>void, setEventHandler:(fn:(ev:object)=>void)=>void}>}
 */
export async function openQuickSession({
  tenantUrl,
  accessToken,
  surfaceType = DEFAULT_SURFACE_TYPE,
  account = null,
  onIdentity = null,
  onEvent = null,
  signal = null,
  openSocket = null,
}) {
  const transport = await resolveWsTransport(account);
  const dial = openSocket
    ? (args) => openSocket({ ...args, socks: transport.socks, relayId: transport.relayId })
    : dialQuickSocket;
  const ws = await dial({ tenantUrl, accessToken, surfaceType });

  const decoder = new EventStreamDecoder();
  let handler = onEvent;
  // 事件可能在 setEventHandler 装上之前到达（connected 之后、回合注册之前的那几个
  // 微任务里，上游就可能推第一批增量）。丢掉它们会让回合一直等到超时，所以先排队，
  // 装上处理器时按序回放。
  const pendingEvents = [];
  let connectedSettled = false;
  let resolveConnected;
  let rejectConnected;
  const connected = new Promise((resolve, reject) => {
    resolveConnected = resolve;
    rejectConnected = reject;
  });
  const settleConnected = (err) => {
    if (connectedSettled) return;
    connectedSettled = true;
    if (err) rejectConnected(err);
    else resolveConnected();
  };

  let closedByUs = false;
  /**
   * 本会话最近出现的 thread（读空闲超时要给上游发 stop_generation，见 readLoop）。
   * 本批每条请求只跑一条 thread，所以单个变量就够；后续批次的多 thread 复用
   * 需要改成集合。
   */
  let activeThreadId = "";
  const close = () => {
    closedByUs = true;
    ws.close();
  };
  ws.onClose = (reason) => {
    settleConnected(new Error(`Amazon Quick WS 在 connected 之前关闭：${reason}`));
    if (!closedByUs) {
      // 连接意外断开：把断流错误交给回合（参考 client.go:1197-1200 的 defer notify）。
      // 走 dispatch 而不是直接调 handler：断开也可能发生在 setEventHandler 之前，
      // 那时必须进队列，否则回合永远等不到事件。
      dispatch(makeEvent("error", {
        errorCode: "stream_closed",
        errorMsg: "upstream WebSocket closed before message_complete",
        retryable: true,
      }));
    }
  };
  // 保活：每 25s WS ping + 应用层 ping（参考 client.go:1123-1153）
  const pingTimer = setInterval(() => {
    if (ws.closed) return;
    try {
      ws.ping();
      ws.sendBinary(encodeAIDPFrame({ type: "ping", payload: { timestamp: Date.now() } }));
    } catch (err) {
      logWarn("amazonquick", `保活失败，关闭连接：${err?.message || err}`);
      close();
    }
  }, PING_INTERVAL_MS);
  if (typeof pingTimer.unref === "function") pingTimer.unref();

  const dispatch = (event) => {
    if (!handler) {
      pendingEvents.push(event);
      return;
    }
    try { handler(event); } catch (err) {
      logWarn("amazonquick", `事件回调异常：${err?.message || err}`);
    }
  };

  // 读空闲 120s（参考 client.go:1203 的 SetReadDeadline）：超时不只是「等不到帧」，
  // 还要先给上游发 stop_generation 再关连接（参考 client.go:385-390）。
  // 这是第 1 批审查 P3 的缺口：原先只在 runQuickTurn 的整体超时/取消里发，
  // 读空闲这条路径直接 dispatch 错误就 return，连接被 onClose 收掉，上游不知道要停。
  const readLoop = async () => {
    for (;;) {
      let frame;
      try {
        frame = await ws.nextBinary(READ_IDLE_TIMEOUT_MS);
      } catch (err) {
        if (!connectedSettled) {
          settleConnected(err);
        } else if (!closedByUs && !ws.closed) {
          // 只有「连接还在、只是没有新帧」才判读空闲超时；对端已经断开时
          // onClose 已经派发过 stream_closed，这里不再重复派发一个不同 code 的错误。
          // 关连接前尽力发 stop_generation（thread 由回合侧按事件 code 处理；
          // 这里能拿到的最新 thread 记在 activeThreadId）。
          if (activeThreadId) {
            try {
              ws.sendBinary(encodeAIDPFrame({
                type: "stop_generation",
                payload: { thread_id: activeThreadId },
              }));
            } catch {
              // 连接已坏，发不出去就算了（错误本体会照常上报）
            }
          }
          dispatch(makeEvent("error", {
            errorCode: "stream_idle_timeout",
            errorMsg: `Amazon Quick 上游 ${READ_IDLE_TIMEOUT_MS / 1000}s 无任何事件（${err?.message || err}）`,
            retryable: true,
          }));
        }
        return;
      }
      for (const raw of decoder.feed(frame)) {
        const decoded = decodeAIDPEvent(raw);
        if (!decoded) continue;          // 保活帧 / 非 rawOutputEvent / 内层解不开
        if (decoded.isError) {
          const text = frameErrorString(decoded);
          logWarn("amazonquick", `上游帧错误：${text}`);
          settleConnected(new Error(text));
          // 参考 client.go:1221-1226：连接级错误帧直接终止读循环。
          // 参考实现在这里只打日志 + 结束读循环（回合侧看到的是「连接已关闭」）；
          // 本仓把 code 与原文一并交给回合（errorMsg 用 frameErrorString 的形态，
          // 上游原文不丢），由 chat 层按可重试错误处理。
          dispatch(makeEvent("error", {
            errorCode: decoded.errorCode,
            errorMsg: text,
            retryable: true,
            failedFrame: "connection",
          }));
          close();
          return;
        }
        let env;
        try {
          env = JSON.parse(decoded.rawJson.toString("utf8"));
        } catch {
          continue;
        }
        if (!isPlainObject(env)) continue;

        if (env.type === "connected") {
          const profile = parseConnectedUserProfile(env.payload);
          if (profile.email || profile.displayName || profile.awsAccountId || profile.externalId) {
            try { onIdentity?.(profile); } catch { /* 身份回填失败不该断连接 */ }
          }
          settleConnected(null);
          continue;
        }

        // threadId 归并顺序（参考 client.go:1242-1258）
        let threadId = typeof env.thread_id === "string" ? env.thread_id : "";
        if (!threadId) threadId = typeof env.session_id === "string" ? env.session_id : "";
        const payload = isPlainObject(env.payload) ? env.payload : null;
        if (!threadId && payload) {
          for (const key of ["thread_id", "kernel_thread_id", "session_id"]) {
            if (typeof payload[key] === "string" && payload[key]) { threadId = payload[key]; break; }
          }
        }

        // approval_requested → 自动拒绝（参考 client.go:1260-1280）
        if (env.type === "approval_requested") {
          const approvalId = typeof payload?.approval_id === "string" ? payload.approval_id : "";
          if (approvalId) {
            const decision = { approval_id: approvalId, decision: "deny" };
            if (threadId) decision.session_id = threadId;
            logInfo("amazonquick", `自动拒绝内置工具审批（thread=${threadId || "-"} tool=${payload?.tool_name || "-"}）`);
            try {
              ws.sendBinary(encodeAIDPFrame({ type: "approval_decision", payload: decision }));
            } catch (err) {
              logWarn("amazonquick", `回 approval_decision 失败：${err?.message || err}`);
            }
          }
          continue;
        }

        if (env.type === "error") {
          const parsed = parseQuickErrorEvent(decoded.rawJson, payload);
          if (parsed.ignore) {
            logInfo("amazonquick", `忽略后台错误帧：${parsed.summary}`);
            continue;
          }
          logWarn("amazonquick", `上游错误帧 thread=${threadId || "-"} ${parsed.summary}`);
          dispatch(parsed.event);
          continue;
        }

        if (!threadId) continue;
        activeThreadId = threadId;

        let event = null;
        switch (env.type) {
          case "text_delta": {
            const delta = typeof payload?.delta === "string" ? payload.delta : "";
            if (delta) event = makeEvent("text_delta", { text: delta });
            break;
          }
          case "thinking_delta": {
            let delta = typeof payload?.delta === "string" ? payload.delta : "";
            if (!delta && typeof payload?.text === "string") delta = payload.text;
            if (delta) event = makeEvent("thinking_delta", { text: delta });
            break;
          }
          case "turn_usage":
            event = makeEvent("turn_usage", { usage: normalizeTurnUsage(payload) });
            break;
          case "message_complete":
            event = makeEvent("complete");
            break;
          case "tool_start":
            event = makeEvent("tool_start", { toolName: typeof payload?.tool_name === "string" ? payload.tool_name : "" });
            break;
          case "guardrail_blocked": {
            let msg = strField(payload, "message", "error");
            if (!msg) msg = "Content blocked by AWS Quick automated guardrail.";
            const reason = strField(payload, "reason", "code");
            logWarn("amazonquick", `guardrail_blocked thread=${threadId} reason=${reason} msg=${JSON.stringify(truncate(msg, 200))}`);
            event = makeEvent("guardrail_blocked", { errorCode: reason, errorMsg: msg });
            break;
          }
          case "usage_blocked": {
            let msg = strField(payload, "message", "error");
            if (!msg) msg = "Amazon Quick usage limit reached.";
            logWarn("amazonquick", `usage_blocked thread=${threadId} msg=${JSON.stringify(truncate(msg, 200))}`);
            event = makeEvent("usage_blocked", { errorCode: "usage_blocked", errorMsg: msg });
            break;
          }
          case "rate_limited": {
            let msg = strField(payload, "message", "error");
            if (!msg) msg = "Amazon Quick rate limit reached.";
            logWarn("amazonquick", `rate_limited thread=${threadId} msg=${JSON.stringify(truncate(msg, 200))}`);
            event = makeEvent("rate_limited", { errorCode: "rate_limited", errorMsg: msg });
            break;
          }
          default:
            break;
        }
        if (event) dispatch(event);
      }
    }
  };

  // 顺序必须与参考一致：先 session_connect，再起读循环、等 connected（client.go:1049-1060）
  ws.sendBinary(encodeAIDPFrame({ type: "session_connect", payload: { surfaceType } }));
  void readLoop();
  let connectedTimer = null;
  const timeout = new Promise((_, reject) => {
    connectedTimer = setTimeout(
      () => reject(new Error("Amazon Quick 等待 connected 帧超时（25s）")),
      CONNECTED_TIMEOUT_MS,
    );
  });
  let abortListener = null;
  const aborted = signal
    ? new Promise((_, reject) => {
      abortListener = () => reject(new Error("请求已取消"));
      if (signal.aborted) abortListener();
      else signal.addEventListener("abort", abortListener, { once: true });
    })
    : null;
  try {
    await Promise.race([connected, timeout, ...(aborted ? [aborted] : [])]);
  } catch (err) {
    clearTimeout(connectedTimer);
    clearInterval(pingTimer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
    close();
    throw err;
  }
  clearTimeout(connectedTimer);
  // ★ 第 1 批审查 P3：连接建立后必须移除 abort 监听。
  //   原先用 `once: true` 只保证「触发一次」，但 signal 若从未 abort，
  //   监听器会一直挂在 signal 上；一个长生命周期 signal（客户端请求级）会
  //   累积 N 个死监听器。这里换成具名函数并在成功/失败两条路径都 removeEventListener。
  if (signal && abortListener) signal.removeEventListener("abort", abortListener);

  return {
    send: (frame) => ws.sendBinary(encodeAIDPFrame(frame)),
    close: () => {
      clearInterval(pingTimer);
      close();
    },
    setEventHandler: (fn) => {
      handler = fn;
      // 回放装上处理器之前积压的事件（按到达顺序，只回放一次）
      while (pendingEvents.length) {
        const event = pendingEvents.shift();
        try { handler(event); } catch (err) {
          logWarn("amazonquick", `事件回调异常：${err?.message || err}`);
        }
      }
    },
  };
}

/* ══════════════════════════════════════════════════════════════
 * 回合
 * ══════════════════════════════════════════════════════════════ */

/**
 * 跑一个回合：发 user_message → 收事件直到 message_complete / 错误 / 超时。
 *
 * 与参考实现 StreamTurn（client.go:259-470）的差异（如实列出）：
 *   · 本函数只跑**一段**；跨段的推进（同一 thread 依次发 part 1..N、吞掉非末段
 *     事件）在 executeQuickTurn 里，照 client.go:413-437。
 *   · message_complete 后若尚未收到 turn_usage，等 800ms 收尾（client.go:450-457）。
 *   · 取消发 stop_generation（client.go:367-373）。
 *   · deleteSession=true（默认）时回合结束发 session_delete（client.go:298-308 的 defer）；
 *     分段回合的前 N-1 段传 false，否则上游会话会被提前删掉。
 *
 * @param {object} p
 * @param {object} p.session openQuickSession 的返回
 * @param {object} p.frame   buildUserMessageFrame 的结果
 * @param {string} p.threadId
 * @param {AbortSignal} [p.signal]
 * @param {(ev:object)=>void} [p.onEvent] 逐事件实时回调（流式下发用）
 * @param {boolean} [p.deleteSession] 回合结束是否发 session_delete（默认 true）
 * @param {number} [p.timeoutMs] 本段整体超时（默认 REQUEST_TIMEOUT_MS；分段回合传剩余预算）
 * @returns {Promise<{usage:object|null, error:object|null, sawComplete:boolean,
 *            text:string, reasoningText:string, timeoutMs:number}>}
 */
export async function runQuickTurn({
  session, frame, threadId, signal = null, onEvent = null, deleteSession = true,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  // 整条回合一个时限（参考实现 StreamTurn 的 ctx）：分段回合由 executeQuickTurn
  // 传入剩余预算，单段回合用默认值。非法 / 非正值回落默认，避免 0 直接超时。
  const limit = Number(timeoutMs);
  const effectiveTimeoutMs = Number.isFinite(limit) && limit > 0 ? limit : REQUEST_TIMEOUT_MS;
  let usage = null;
  let settled = false;
  let completed = false;
  let error = null;
  let drainTimer = null;
  let text = "";
  let reasoningText = "";
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  const finish = (err) => {
    if (settled) return;
    settled = true;
    error = err || null;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    resolveDone();
  };

  const handler = (ev) => {
    if (ev.kind === "text_delta") text += ev.text;
    else if (ev.kind === "thinking_delta") reasoningText += ev.text;
    try { onEvent?.(ev); } catch { /* 回调异常不打断回合 */ }
    if (ev.kind === "text_delta" || ev.kind === "thinking_delta" || ev.kind === "tool_start") return;
    if (ev.kind === "turn_usage") {
      usage = ev.usage || null;
      if (completed) finish(null);   // 参考 client.go:440-449：完成后收到 usage 立即收尾
      return;
    }
    if (ev.kind === "complete") {
      completed = true;
      if (usage) {
        finish(null);
      } else if (!drainTimer) {
        drainTimer = setTimeout(() => finish(null), COMPLETE_DRAIN_MS);
      }
      return;
    }
    // guardrail_blocked / usage_blocked / rate_limited / error
    finish(ev);
  };
  session.setEventHandler(handler);

  const onAbort = () => {
    try {
      session.send({ type: "stop_generation", payload: { thread_id: threadId } });
    } catch (err) {
      logWarn("amazonquick", `发 stop_generation 失败：${err?.message || err}`);
    }
    finish(makeEvent("error", { errorCode: "context_canceled", errorMsg: "请求已取消" }));
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const overallTimer = setTimeout(() => {
    try {
      session.send({ type: "stop_generation", payload: { thread_id: threadId } });
    } catch { /* 已断开 */ }
    finish(quickTimeoutEvent(effectiveTimeoutMs));
  }, effectiveTimeoutMs);
  if (typeof overallTimer.unref === "function") overallTimer.unref();

  try {
    session.send(frame);
  } catch (err) {
    finish(makeEvent("error", {
      errorCode: "stream_closed",
      errorMsg: `发送 user_message 失败：${err?.message || err}`,
      retryable: true,
    }));
  }

  await done;
  clearTimeout(overallTimer);
  if (signal) signal.removeEventListener("abort", onAbort);

  // 回合结束一律 session_delete（参考 client.go:298-308 的 defer）；
  // 分段回合的非末段传 deleteSession=false（会话要留给下一段）。
  if (deleteSession) {
    try {
      session.send({ type: "session_delete", payload: { session_id: threadId } });
    } catch (err) {
      logWarn("amazonquick", `发 session_delete 失败：${err?.message || err}`);
    }
  }

  return { usage, error, sawComplete: completed, text, reasoningText, timeoutMs: effectiveTimeoutMs };
}

/**
 * 一条请求 = 一条会话：拨号 + 握手 + 规划分段 + 按序跑 1..N 段 + 关连接。
 *
 * ★ 分段执行照参考实现 StreamTurn（client.go:259-470）：
 *   · 所有段共用同一个 thread_id / session（Quick 靠 thread 保留前几段的上下文）；
 *   · 非末段的事件全部内部吞掉（onEvent 传 null，含它们的 turn_usage），
 *     但 error / guardrail_blocked / usage_blocked / rate_limited 会作为回合错误
 *     返回并终止后续段（client.go:414-420）；
 *   · 非末段不发 session_delete（deleteSession:false），末段/出错时恰好发一次
 *     （client.go:298-308 的 defer 语义）；
 *   · 末段按普通回合流式，onEvent 逐事件下发。
 *
 * @param {object} p
 * @param {string} p.tenantUrl
 * @param {string} p.accessToken
 * @param {string} [p.surfaceType]
 * @param {string} p.agentMode
 * @param {string} p.thinkingEffort
 * @param {string} [p.customPrompt]
 * @param {string} p.text
 * @param {string} [p.compactCustomPrompt]
 * @param {string} [p.toolInlineCustomPrompt]
 * @param {string} [p.stageableSystemBody]
 * @param {string} [p.stageableCustomBody]
 * @param {Array<object>|null} [p.attachments]
 * @param {string|null} [p.threadId] 复用调用方给定的 thread（图片附件投递与对话回合必须同 thread）
 * @param {object|null} [p.account]
 * @param {AbortSignal} [p.signal]
 * @param {(ev:object)=>void} [p.onEvent] 实时事件回调（只有末段回调）
 * @param {(args:object)=>Promise<object>} [p.openSocket] 单测注入
 * @param {number} [p.requestTimeoutMs] 整条回合的总预算（默认 REQUEST_TIMEOUT_MS）
 * @param {()=>number} [p.now] 时钟注入（单测用，默认 Date.now）
 * @param {Function} [p.runTurn] 单段执行注入（单测用；默认 runQuickTurn，用来观测每段实际拿到的 timeoutMs）
 * @returns {Promise<{threadId:string, usage:object|null, error:object|null,
 *            sawComplete:boolean, text:string, reasoningText:string,
 *            identity:object|null, turns:number, segmentTimeouts:number[]}>}
 */
export async function executeQuickTurn({
  tenantUrl,
  accessToken,
  surfaceType = DEFAULT_SURFACE_TYPE,
  agentMode,
  thinkingEffort,
  customPrompt = "",
  text,
  compactCustomPrompt = "",
  toolInlineCustomPrompt = "",
  stageableSystemBody = "",
  stageableCustomBody = "",
  attachments = null,
  threadId: threadIdIn = null,
  account = null,
  signal = null,
  onEvent = null,
  openSocket = null,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  now = Date.now,
  runTurn = runQuickTurn,
}) {
  // 整条回合一个总时限（参考实现 StreamTurn 的 ctx 语义）：分段用同一个预算，
  // 每段把 timeoutMs 设为剩余值；预算耗尽就不再发下一段。此前每段各算一次
  // 600 秒，16 段最坏能拖到约 160 分钟。
  const parsedBudget = Number(requestTimeoutMs);
  const budgetMs = Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : REQUEST_TIMEOUT_MS;
  const budgetStart = now();
  const elapsedMs = () => Math.max(0, now() - budgetStart);
  const segmentTimeouts = [];
  // 图片附件（Q5）在第 ③ 步投递进 files/upload/<threadId>，对话回合必须用同一个
  // thread_id，否则 Quick 侧看不到那些附件（参考 StreamTurn 的
  // `if threadID == "" { threadID = NewUUID() }`，client.go:259-266）。
  const threadId = String(threadIdIn == null ? "" : threadIdIn).trim() || randomUUID();
  // 先规划再拨号：context_overflow 是确定性失败，不该白建一条 WS（参考实现
  // 也在 getOrDialConn 之前调 PlanTurnFrames，见 client.go:269-274）。
  const plan = planTurnFrames({
    text,
    customPrompt,
    thinkingEffort,
    compactCustomPrompt,
    toolInlineCustomPrompt,
    stageableSystemBody,
    stageableCustomBody,
    attachments,
  }, surfaceType, agentMode, MaxInnerUserMessageBytes);
  const turns = plan.turns;
  if (turns.length > 1) {
    const finalCP = turns[turns.length - 1].customPrompt;
    const keepCpInline = customPrompt === "" || finalCP === customPrompt;
    logInfo("amazonquick",
      `[quick-ws] staging oversized prompt account=${account?.id || "-"} thread=${threadId}`
      + ` inner_bytes=${plan.singleSize} cp_bytes=${Buffer.byteLength(customPrompt, "utf8")}`
      + ` final_cp_bytes=${Buffer.byteLength(finalCP, "utf8")}`
      + ` text_bytes=${Buffer.byteLength(String(text == null ? "" : text), "utf8")}`
      + ` atts=${attachments ? attachments.length : 0} keep_cp_inline=${keepCpInline} parts=${turns.length}`);
  }

  let identity = null;
  const session = await openQuickSession({
    tenantUrl,
    accessToken,
    surfaceType,
    account,
    signal,
    openSocket,
    onIdentity: (profile) => { identity = profile; },
    // 事件只经 runQuickTurn 的 setEventHandler 消费：这里传 null 让 openQuickSession
    // 把 early 事件排队，runQuickTurn 装上处理器时再回放（不会丢首字）。
    onEvent: null,
  });

  const lastIdx = turns.length - 1;
  let lastResult = null;
  try {
    for (let idx = 0; idx <= lastIdx; idx += 1) {
      const turn = turns[idx];
      const isFinal = idx === lastIdx;
      // 整条回合一个总时限：每段拿到的是预算的剩余值。剩余 ≤ 0 时不再发下一段，
      // 直接按现有超时错误返回（此时前面非末段还没发 session_delete，补发一次）。
      const remainingMs = budgetMs - elapsedMs();
      segmentTimeouts.push(remainingMs);
      if (remainingMs <= 0) {
        try {
          session.send({ type: "session_delete", payload: { session_id: threadId } });
        } catch (err) {
          logWarn("amazonquick", `发 session_delete 失败：${err?.message || err}`);
        }
        return {
          usage: null,
          error: quickTimeoutEvent(budgetMs),
          sawComplete: false,
          text: "",
          reasoningText: "",
          timeoutMs: remainingMs,
          threadId,
          identity,
          turns: turns.length,
          segmentTimeouts,
        };
      }
      const frame = buildUserMessageFrame({
        threadId,
        surfaceType,
        agentMode,
        thinkingEffort: turn.thinkingEffort,
        customPrompt: turn.customPrompt,
        text: turn.text,
        attachments: turn.attachments,
      });
      // 非末段的事件全部吞掉：onEvent 传 null，deleteSession:false。
      const result = await runTurn({
        session,
        frame,
        threadId,
        signal,
        onEvent: isFinal ? onEvent : null,
        deleteSession: isFinal,
        timeoutMs: remainingMs,
      });
      if (result.error) {
        if (!isFinal) {
          // 参考实现的 defer 在**任何**返回路径都发一次 session_delete
          // （client.go:298-308）；这里补发，保证上游会话不被留在半途。
          try {
            session.send({ type: "session_delete", payload: { session_id: threadId } });
          } catch (err) {
            logWarn("amazonquick", `发 session_delete 失败：${err?.message || err}`);
          }
        }
        return { ...result, threadId, identity, turns: turns.length, segmentTimeouts };
      }
      lastResult = result;
    }
    return { ...lastResult, threadId, identity, turns: turns.length, segmentTimeouts };
  } finally {
    // 给 session_delete 一个写出窗口再关 socket（本批每条请求关一条连接，
    // 参考实现的连接是常驻的，不涉及这一步）。
    await new Promise((resolve) => setTimeout(resolve, 50));
    session.close();
  }
}
