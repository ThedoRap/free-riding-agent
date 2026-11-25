import { randomUUID } from "node:crypto";
import { openNoiseChannel } from "./noise-ws.js";
import { NoiseTransport, headersFromObject, headersToObject } from "./noise-transport.js";

/**
 * Muse "hatch" 网关的 Noise 通道客户端。
 *
 * 分层（自底向上）：
 *   net/noise-ws.js       WS 客户端（可挂 SOCKS5）
 *   net/noise-xx.js       Noise_XX_25519_AESGCM_SHA256 握手
 *   net/noise-transport.js 内层 HTTP-in-Noise + protobuf 分块
 *   net/muse-noise-client.js ← 本文件：对上层暴露 request()
 *
 * ── 已确认的协议事实（来自前端 bundle）─────────────────────────
 * · 入口：wss://hatch.metaaivm.com/v1/noise?vm_id=<uuid>
 * · vm_id 必须与登录会话绑定，否则源站直接 401/404（不是我们的 bug）
 * · 握手 msg1 的 payload 可带 notaryToken（`delegation.` 前缀需先 endorse）
 * · 应用层服务名：daemon / sentinel / vault / authd / ssh_access
 * · 请求 = ServiceFrame.request(ApplicationRequest{verb,path,headers,body,end_body})
 * · 响应 = ServiceFrame.response(ApplicationResponse{status,headers,body,end_body})
 *          + 后续 ServiceFrame.bodyChunk 流
 *
 * ── 边界 ────────────────────────────────────────────────────
 * 不做 notary endorsement（需要 VM 的 recovery key，属于登录态资产），
 * 只负责「给一个可用 vm_id + 可选 cookie，把 HTTP 请求送进去并读回来」。
 */

/** 默认 UA —— 与 muse.ai 前端一致，避免被指纹层拦掉。 */
export const MUSED_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * 建立一个已握手的 Muse Noise 连接。
 *
 * @param {object} opts
 * @param {string} opts.vmId        VM UUID（登录后从 /api/session 拿）
 * @param {string} [opts.cookie]    muse.ai 的 Cookie 串
 * @param {string} [opts.notaryToken] notary token（`X-Hatch-Notary-Authorization`）
 * @param {string} [opts.authToken] shared_agent 模式的 OAuth auth_token（走 query）
 * @param {string} [opts.socks]     socks5://127.0.0.1:21002（服务器出网必须）
 * @param {string} [opts.host]      默认 hatch.metaaivm.com
 * @param {number} [opts.timeoutMs]
 * @param {Uint8Array} [opts.payload] 握手 msg1 payload
 */
export async function connectMuseNoise({
  vmId,
  cookie = "",
  notaryToken = "",
  authToken = "",
  socks = null,
  host = "hatch.metaaivm.com",
  timeoutMs = 25000,
  payload = new Uint8Array(0),
} = {}) {
  if (!vmId) throw new Error("缺少 vmId（Noise 网关要求 ?vm_id=）");
  const params = new URLSearchParams();
  params.set("vm_id", vmId);
  // shared_agent 通道：OAuth token 走 query（见 bundle 的 f() 构造器）
  if (authToken) {
    params.set("auth_token", authToken);
    params.set("app_id", "hatch-web");
    params.set("request_id", randomUUID());
  }
  const url = `wss://${host}/v1/noise?${params.toString()}`;
  const headers = { "User-Agent": MUSED_UA, Origin: "https://muse.ai" };
  if (cookie) headers.Cookie = cookie;
  // notary 头只在没有 auth_token 时使用：两者是互斥的身份来源，同时带会 401。
  // 2026-10-28 实测：auth_token(query) → WS OPEN；notary 头/query → error。
  if (!authToken && notaryToken) headers["X-Hatch-Notary-Authorization"] = notaryToken;
  const channel = await openNoiseChannel({ url, headers, socks, payload, timeoutMs });
  const transport = new NoiseTransport(channel.send, channel.recv);
  return { ...channel, transport, origin: `https://${host}`, vmId };
}

function routerFor(conn) {
  if (!conn.__requestRouter) conn.__requestRouter = { pending: new Map(), pump: null };
  return conn.__requestRouter;
}

function finishRequest(router, streamId, { result = null, error = null } = {}) {
  const pending = router.pending.get(streamId);
  if (!pending) return;
  clearTimeout(pending.timer);
  if (typeof pending.cleanup === "function") {
    try { pending.cleanup(); } catch { /* 清理失败不影响结果 */ }
  }
  router.pending.delete(streamId);
  if (error) pending.reject(error);
  else pending.resolve({
    status: pending.status,
    headers: pending.headers,
    body: Buffer.concat(pending.chunks),
  });
}

/** 取消用的错误：名字/码固定，调用方按 name 判断是「主动取消」而不是上游故障。 */
function abortError() {
  const err = new Error("请求已取消");
  err.name = "AbortError";
  err.code = "aborted";
  return err;
}

/** 单连接按 streamId 分发，允许 subscribe 与 chat.stream 并发。 */
async function pumpRequests(conn) {
  const router = routerFor(conn);
  if (router.pump) return;
  router.pump = (async () => {
    try {
      while (router.pending.size > 0) {
        let raw;
        try {
          raw = await conn.ws.nextBinary(250);
        } catch (err) {
          if (/超时|timeout/i.test(String(err?.message || err))) continue;
          throw err;
        }
        const event = await conn.transport.decryptFrame(new Uint8Array(raw));
        if (!event) continue;
        const pending = router.pending.get(event.streamId);
        if (!pending) continue;
        let added = null;
        let end = false;
        if (event.case === "response") {
          pending.status = event.response.status;
          pending.headers = headersToObject(event.response.headers);
          if (event.response.body && event.response.body.length) {
            added = Buffer.from(event.response.body);
            pending.chunks.push(added);
          }
          end = event.response.endBody === true;
        } else if (event.case === "bodyChunk") {
          if (event.data && event.data.length) {
            added = Buffer.from(event.data);
            pending.chunks.push(added);
          }
          end = event.endBody === true;
        } else if (event.case === "reset") {
          finishRequest(router, event.streamId, {
            error: new Error(`Noise 流被重置：${event.reset.code} ${event.reset.reason || ""}`.trim()),
          });
          continue;
        } else {
          continue;
        }
        // 按分片回调：只给这次新增的字节，累计语义仍由 stopWhen 承担。
        // 结束帧带的字节也算一次「并入」，所以回调在 endBody 判断之前。
        if (added && typeof pending.onBodyChunk === "function") {
          try {
            pending.onBodyChunk(added, {
              status: pending.status,
              headers: pending.headers,
              event,
            });
          } catch (err) {
            finishRequest(router, event.streamId, { error: err });
            continue;
          }
        }
        if (end) {
          finishRequest(router, event.streamId, { result: true });
          continue;
        }
        if (typeof pending.stopWhen === "function") {
          let stop = false;
          try {
            stop = pending.stopWhen(Buffer.concat(pending.chunks).toString("utf8"), {
              status: pending.status,
              headers: pending.headers,
              event,
            });
          } catch (err) {
            finishRequest(router, event.streamId, { error: err });
            continue;
          }
          if (stop) finishRequest(router, event.streamId, { result: true });
        }
      }
    } catch (err) {
      for (const streamId of [...router.pending.keys()]) finishRequest(router, streamId, { error: err });
    } finally {
      router.pump = null;
    }
  })();
}

/**
 * 发一个完整 HTTP 请求，收完整个响应体。
 * stopWhen(rawText, {status,headers,event}) 可在长订阅中提前结束读取。
 * onBodyChunk(chunk, {status,headers,event}) 每并入一段新响应体字节回调一次。
 * signal（AbortSignal）中止这次请求（不影响同连接上的其它 streamId）。
 *
 * @returns {Promise<{status:number, headers:object, body:Buffer}>}
 */
export async function request(conn, {
  service = "daemon", method = "GET", path, headers = {}, body = null,
  timeoutMs = 60000, stopWhen = null, onSent = null, onBodyChunk = null, signal = null,
} = {}) {
  if (!path) throw new Error("request: 缺少 path");
  // 已经取消的 signal 连请求都不发：否则会把一个注定没人读的请求送给上游。
  if (signal && signal.aborted) throw abortError();
  const { transport, ws } = conn;
  const reqHeaders = headersFromObject({
    Host: conn.origin ? new URL(conn.origin).host : "hatch.metaaivm.com",
    "User-Agent": MUSED_UA,
    Accept: "*/*",
    ...headers,
  });
  const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);

  const { streamId, frames } = await transport.encryptHttpRequest({
    service, httpMethod: method, path, headers: reqHeaders, body: bodyBuf,
  });
  const router = routerFor(conn);
  const completion = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finishRequest(router, streamId, { error: new Error("Noise 请求超时") }), timeoutMs);
    // 每个请求自己的清理钩子：结束（成功/失败/中止）都要移除 signal 监听，
    // 否则长连接上反复取消会把监听器堆在同一个 AbortSignal 上。
    let onAbort = null;
    const cleanup = () => {
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    };
    router.pending.set(streamId, {
      status: 0,
      headers: {},
      chunks: [],
      stopWhen,
      onBodyChunk,
      resolve,
      reject,
      timer,
      cleanup,
    });
    if (signal) {
      if (signal.aborted) {
        finishRequest(router, streamId, { error: abortError() });
        return;
      }
      onAbort = () => finishRequest(router, streamId, { error: abortError() });
      signal.addEventListener("abort", onAbort);
    }
  });
  pumpRequests(conn);
  try {
    for (const frame of frames) ws.sendBinary(frame);
    if (typeof onSent === "function") onSent();
  } catch (err) {
    finishRequest(router, streamId, { error: err });
  }
  return completion;
}

/** 便捷：GET JSON。 */
export async function requestJson(conn, path, options = {}) {
  const resp = await request(conn, { ...options, method: "GET", path });
  const text = resp.body.toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch { /* 保留原文 */ }
  return { ...resp, text, json };
}
