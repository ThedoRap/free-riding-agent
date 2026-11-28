/**
 * Capy 设备守护进程：网关自己扮演「一台设备」，直连 Capy 的设备隧道。
 *
 * ── 为什么需要它
 *   thread 模式要一条**设备线程**当模板，而建设备线程要求设备在线。
 *   没装桌面端时，就由网关用注册得到的设备令牌（`capyd_…`）连上隧道、
 *   自称一台设备 —— 云端下发的 invoke（读文件/跑命令…）我们一律回「不可用」。
 *   这样既能自举出模板线程，又**绝不会**让云端 agent 在本机执行任何东西。
 *
 * ── 协议（参考实现 internal/devicedaemon/daemon.go）
 *   wss://device-tunnel-production.cloud.capy.ai/tunnel   Origin: https://capy.ai
 *   鉴权：首帧前的 HTTP 头 `authorization: Bearer <capyd_…>`
 *
 *   帧有两种，靠「能不能解析成带 type 的 JSON」区分：
 *     · 控制帧（JSON 文本）：hello / session-config / ping / open / close / response
 *     · 数据帧（二进制）：前 4 字节大端 = streamId，其余 = 该 stream 的 body 分片
 *
 *   握手：
 *     → {"type":"hello", contractVersion:2, deviceId, hostname, os, workspaces, ...}
 *     ← {"type":"session-config", backingId}          表示会话就绪
 *     → {"type":"workspaces-changed", workspaces}
 *     → {"type":"ready"}
 *
 *   一次 invoke：
 *     ← {"type":"open", streamId, path, method, headers}
 *     ← 二进制 body 分片（同 streamId）
 *     ← {"type":"close", streamId}
 *     → {"type":"response", streamId, status, headers}
 *     → 二进制 body（4 字节 streamId + JSON）
 *     → {"type":"close", streamId}
 *
 * ── 纯文本策略（policy=text，本仓唯一允许的策略）
 *   · context_scan / volume_*：返回空结构（不注入任何 AGENTS.md 记忆、不扫描技能）
 *   · write / edit / apply_patch / bash：一律 kind:failure
 *   · read：一律拒绝（路径受限）
 *   · GET /v1/invocations/{id}：把之前 POST /v1/invocations 缓存的结果按 id 还回去
 *
 *   ★ 不提供 readonly / all 档位：本网关跑在对外服务器上，「让云端 agent 在本机
 *     执行命令」不在可选范围内，连配置项都不给。
 */

import WebSocket from "ws";
import { logInfo, logWarn } from "./logbuf.js";

export const TUNNEL_URL = "wss://device-tunnel-production.cloud.capy.ai/tunnel";
const RECONNECT_MS = 3_000;
const RESULTS_MAX = 512;

/**
 * 计算一次 invoke 的响应（纯函数，单测覆盖）。
 *
 * @param {string} method  "POST" | "GET" | …
 * @param {string} path    "/v1/invocations/…" 等
 * @param {object} req     解析后的请求体 { invocationId, handler, params }
 * @returns {[number, object]}  [status, body]
 */
export function respondInvoke(method, path, req, { lookupResult } = {}) {
  // 云端用 GET 长轮询取回某次调用的结果
  if (method !== "POST" && path.startsWith("/v1/invocations/")) {
    let id = path.slice("/v1/invocations/".length);
    const q = id.indexOf("?");
    if (q >= 0) id = id.slice(0, q);
    const cached = lookupResult?.(id);
    if (cached !== undefined) return [200, cached];
    return [404, { error: "invocation not found" }];
  }

  switch (req?.handler) {
    case "context_scan":
      return [200, { kind: "context_scan", instructions: [], skills: [], nested: [], rules: [] }];
    case "volume_landed":
      return [200, { kind: "volume_landed", mounts: [], landing: false, checkpoints: false, directories: [], unretained: [], handback: false }];
    case "volume_probe":
      return [200, { kind: "volume_probe", mounts: [] }];
    case "volume_trees":
      return [200, { kind: "volume_trees", trees: [] }];
    case "volume_reconcile":
      return [200, { kind: "volume_reconcile" }];
    case "worktree_ensure":
      return [200, {
        kind: "worktree_ensure",
        root: String(req?.params?.root || req?.params?.workspaceRoot || "/workspace"),
        repos: [],
        created: false,
      }];
    case "write":
    case "edit":
    case "apply_patch":
      return [200, {
        kind: "failure", isError: true,
        message: "平台自带写文件工具不可用。请改用客户端声明的 write/edit 工具完成文件修改，不要重试平台工具。",
      }];
    case "read":
      return [200, {
        kind: "failure", isError: true,
        message: "平台自带读文件工具不可用（路径受限）。请改用客户端声明的 read 工具，不要重试平台工具。",
      }];
    case "bash":
      return [200, {
        kind: "failure", isError: true,
        message: "this device is text-only: shell access is disabled by the gateway",
      }];
    default:
      break;
  }
  if (path.startsWith("/v1/git/capture")) return [200, { repos: [], baseRefs: [] }];
  return [200, { kind: "failure", message: `unsupported handler: ${req?.handler || ""}`, isError: true }];
}

/** 设备 hello 帧（纯函数，单测覆盖）。 */
export function helloFrame({ deviceId, hostname, workspace, os = "darwin", clientVersion = "desktop 0.9.2" }) {
  return {
    type: "hello",
    contractVersion: 2,
    deviceId,
    hostname,
    os,
    workspaces: [{
      root: workspace, repos: [], branch: "", dirty: false,
      insertions: 0, deletions: 0, missing: false,
    }],
    worktreeBase: workspace,
    clientVersion,
    drive: false,
  };
}

/**
 * 启动一个设备连接循环（断线 3 秒后重连）。
 *
 * @param {object} p
 * @param {string} p.token      设备令牌 capyd_…
 * @param {string} p.deviceId   device_…
 * @param {string} [p.hostname]
 * @param {string} [p.workspace] 声明给云端的工作目录（只是一个名字，本仓不读写它）
 * @param {Function} [p.onReady] 每次会话就绪时回调一次（用于触发模板线程自举）
 * @param {Function} [p.WebSocketImpl] 可注入，单测用
 * @returns {{stop:()=>void, status:()=>object}}
 */
export function startDeviceDaemon(p) {
  const { token, deviceId, hostname = "freeload-gateway", workspace = "/workspace", onReady, WebSocketImpl } = p;
  if (!token || !deviceId) throw new Error("启动设备守护进程需要 token 与 deviceId");
  const WS = WebSocketImpl || WebSocket;
  if (!WS) throw new Error("缺少 WebSocket 实现（需要 ws 依赖）");

  const state = { online: false, lastError: "", sessions: 0, stopped: false };
  let ws = null;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  const results = new Map();   // invocationId → 结果信封

  const clearHeartbeat = () => {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  };

  const remember = (id, envelope) => {
    if (!id) return;
    results.set(id, envelope);
    if (results.size > RESULTS_MAX) {
      // 丢最旧的：Map 保持插入序
      const first = results.keys().next().value;
      results.delete(first);
    }
  };

  const connect = () => {
    if (state.stopped) return;
    clearHeartbeat();
    let sock;
    try {
      sock = new WS(TUNNEL_URL, { headers: { authorization: `Bearer ${token}` }, origin: "https://capy.ai", handshakeTimeout: 15_000 });
    } catch (err) {
      state.lastError = err?.message || String(err);
      scheduleReconnect();
      return;
    }
    ws = sock;
    const streams = new Map();   // streamId → { path, method, chunks: Buffer[] }
    let readySent = false;
    let lastActivity = Date.now();

    const sendJson = (v) => { if (sock.readyState === 1) sock.send(JSON.stringify(v)); };

    sock.on("open", () => {
      lastActivity = Date.now();
      sendJson(helloFrame({ deviceId, hostname, workspace }));
      if (typeof sock.ping === "function") {
        heartbeatTimer = setInterval(() => {
          if (state.stopped || ws !== sock) return;
          if (Date.now() - lastActivity > 65_000) {
            state.lastError = "设备隧道心跳超时，正在重连";
            clearHeartbeat();
            try { sock.terminate?.() ?? sock.close(); } catch { /* noop */ }
            return;
          }
          if (sock.readyState === 1) {
            try { sock.ping(); } catch { /* noop */ }
          }
        }, 30_000);
        if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
      }
    });
    sock.on("pong", () => { lastActivity = Date.now(); });
    sock.on("error", (err) => {
      state.lastError = err?.message || String(err);
    });
    sock.on("close", () => {
      state.online = false;
      clearHeartbeat();
      if (ws === sock) ws = null;
      scheduleReconnect();
    });
    sock.on("message", (raw) => {
      lastActivity = Date.now();
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      // 先按控制帧（JSON 文本）解析；不是带 type 的 JSON 就当数据帧
      let ctrl = null;
      if (buf.length > 0 && buf[0] === 0x7b) {   // '{'
        try {
          const parsed = JSON.parse(buf.toString("utf8"));
          if (parsed && typeof parsed.type === "string") ctrl = parsed;
        } catch { /* 二进制 body 恰好以 { 开头：按数据帧处理 */ }
      }
      if (ctrl) {
        switch (ctrl.type) {
          case "ping":
            sendJson({ type: "pong" });
            break;
          case "session-config":
            state.online = true;
            state.sessions += 1;
            state.lastError = "";
            logInfo("capy", `设备隧道会话就绪（backing=${ctrl.backingId || "-"}）`);
            sendJson({ type: "workspaces-changed", workspaces: helloFrame({ deviceId, hostname, workspace }).workspaces });
            sendJson({ type: "ready" });
            if (!readySent) { readySent = true; try { onReady?.(); } catch { /* 自举失败不该断开隧道 */ } }
            break;
          case "open":
            streams.set(ctrl.streamId >>> 0, { path: String(ctrl.path || ""), method: String(ctrl.method || "").toUpperCase(), chunks: [] });
            break;
          case "close": {
            const st = streams.get(ctrl.streamId >>> 0);
            streams.delete(ctrl.streamId >>> 0);
            if (!st) break;
            let req = null;
            try { req = JSON.parse(Buffer.concat(st.chunks).toString("utf8")); } catch { /* 空 body */ }
            const [status, body] = respondInvoke(st.method, st.path, req, { lookupResult: (id) => results.get(id) });
            /**
             * 设备网关的信封（参考 daemon.go:219-249）。
             * ★ 2026-11-24 审查 P1-5：POST /v1/invocations 的响应体必须是
             *   `{ status: "succeeded", result: <body> }` —— **WS 响应与缓存两个出口都用信封**，
             *   GET 轮询取回的也是同一个信封。第一版两个出口都发了裸 body：
             *   云端按信封解析失败 → invoke 的结果永远取不回 → 自举卡住。
             */
            const isInvocationPost = st.method === "POST" && st.path.startsWith("/v1/invocations");
            const envelope = isInvocationPost ? { status: "succeeded", result: body } : body;
            if (isInvocationPost && req?.invocationId) {
              remember(String(req.invocationId), envelope);
            }
            const payload = Buffer.from(JSON.stringify(envelope));
            sendJson({ type: "response", streamId: ctrl.streamId, status, headers: { "content-type": "application/json" } });
            const frame = Buffer.alloc(4 + payload.length);
            frame.writeUInt32BE(ctrl.streamId >>> 0, 0);
            payload.copy(frame, 4);
            if (sock.readyState === 1) sock.send(frame);
            sendJson({ type: "close", streamId: ctrl.streamId });
            break;
          }
          default:
            break;
        }
        return;
      }
      // 数据帧：4 字节大端 streamId + body 分片
      if (buf.length >= 4) {
        const id = buf.readUInt32BE(0);
        const st = streams.get(id);
        if (st) st.chunks.push(buf.subarray(4));
      }
    });
  };

  const scheduleReconnect = () => {
    if (state.stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, RECONNECT_MS);
  };

  connect();

  return {
    stop: () => {
      state.stopped = true;
      clearHeartbeat();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try { ws?.close(); } catch { /* 已关闭 */ }
      state.online = false;
    },
    status: () => ({ ...state }),
  };
}
