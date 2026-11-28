/**
 * Capy realtime 订阅：单条线程的增量事件（首字时间、逐字文本、每步 usage）。
 *
 * ── 为什么需要它（参考实现 realtime.go 头注释）
 *   REST `/events` 只在 assistant **committed** 时给完整结果，拿不到「首字」和
 *   生成速度；实时通道给的是 llm-event 增量（text-delta / tool-input-delta /
 *   step-finish）。本仓用它做三件事：① 真流式下发正文增量；② 记录首字延迟；
 *   ③ 给 `runTurn` 的「排队 / 停滞」判定提供「上游是否已经在生成」的证据 ——
 *   任何 llm-event（含 reasoning-delta / step-start）都算已开始生成，而不只是正文。
 *   连接失败不影响正确性 —— runTurn 会退回纯轮询，只是首字要等整段落地。
 *
 * ── 为什么「是否在生成」不能只看正文（2026-11-28 capyq）
 *   思考模式下模型先吐 `reasoning-delta`，正文（text-delta / tool-call）和 REST
 *   committed 都可能晚几十秒。只数正文会让「正在思考」被误判成「上游排队」或
 *   「回合停滞」（参考实现 turn.go:335 也是只数正文，这里是有意偏离）。
 *   所以额外暴露 `llmEvents`（所有 llm-event 帧的计数）与 `open`（连接状态）：
 *   只有连接**确实打开**时，「没见到任何 llm-event」才能作为排队证据。
 *
 * ── 协议
 *   wss://realtime-production.cloud.capy.ai/realtime   （Origin: https://capy.ai）
 *   → {"type":"auth","token":<jwt>}
 *   → {"type":"subscribe","scopes":["jam:<jamId>"]}
 *   ← {"type":"delta","delta":{"type":"llm-event","event":{...}}}
 *
 * ── 事件类型（event.type）
 *   reasoning-delta    event.text            思考增量
 *   step-start                              新步骤开始（分段思考用）
 *   text-delta         event.text            正文增量（event.id = 块 id）
 *   tool-input-start   event.id              工具入参开始
 *   tool-input-delta   event.text            工具入参增量（**message_user 的最终答复走这里**）
 *   tool-call          event.name/input      工具最终入参（补足增量没覆盖的部分）
 *   step-finish/finish event.usage           usage（两者同一份，只计一次）
 *
 * ── 为什么 message_user 的入参要特殊处理
 *   平台把「最终答复」放在 message_user 工具调用的 JSON 入参 `{state, text}` 里，
 *   一片一片吐出来。要把它当正文流式下发，就得从**还没闭合的 JSON** 里把 text
 *   字段已到达的前缀解出来 —— jsonStringFieldPrefix 就是干这个的。
 */

import WebSocket from "ws";
import { usageFromMap } from "./capy.js";

export const REALTIME_URL = "wss://realtime-production.cloud.capy.ai/realtime";

/**
 * 仅供测试：替换订阅用的 WebSocket 构造（传 null 还原真实构造）。生产代码不得调用。
 *
 * 默认 null 时 subscribeRealtime 走 `new WebSocket(REALTIME_URL, {...})` ——
 * 生产出网路径与没有这个缝之前逐字节相同。单测用它换成假 WS，避免连真实地址。
 */
let realtimeSocketFactory = null;
export function __setRealtimeSocketFactoryForTest(factory) {
  realtimeSocketFactory = typeof factory === "function" ? factory : null;
}

function hexVal(b) {
  if (b >= 48 && b <= 57) return b - 48;          // 0-9
  if (b >= 97 && b <= 102) return b - 87;         // a-f
  if (b >= 65 && b <= 70) return b - 55;          // A-F
  return -1;
}

/**
 * 从 buf[pos] 处解码一个 JSON 字符串（允许未收尾）。
 * @returns {[value:string, next:number, complete:boolean]}
 */
function jsonStringAt(buf, pos) {
  if (pos >= buf.length || buf[pos] !== '"') return ["", pos, false];
  pos += 1;
  let out = "";
  while (pos < buf.length) {
    const c = buf[pos];
    if (c === '"') return [out, pos + 1, true];
    if (c === "\\") {
      if (pos + 1 >= buf.length) return [out, pos, false];
      const esc = buf[pos + 1];
      switch (esc) {
        case '"': case "\\": case "/": out += esc; pos += 2; break;
        case "n": out += "\n"; pos += 2; break;
        case "t": out += "\t"; pos += 2; break;
        case "r": out += "\r"; pos += 2; break;
        case "b": out += "\b"; pos += 2; break;
        case "f": out += "\f"; pos += 2; break;
        case "u": {
          if (pos + 6 > buf.length) return [out, pos, false];
          let cp = 0;
          for (let i = 2; i < 6; i += 1) cp = cp * 16 + hexVal(buf.charCodeAt(pos + i));
          out += String.fromCharCode(cp);
          pos += 6;
          break;
        }
        default: out += esc; pos += 2;
      }
      continue;
    }
    out += c;
    pos += 1;
  }
  return [out, pos, false];
}

/**
 * 从一个可能还没写完的 JSON 对象里取出根级字符串字段的当前值。
 *
 * ★ 只在遇到目标字段**之前**跳过其它字段，且只支持字符串与简单标量 ——
 *   入参是 `{state, text}` 这种扁平结构，够用；遇到嵌套对象/数组就直接放弃
 *   （返回空），比解析出半个错位的值安全。
 *
 * @returns {string} 已到达的部分；还没到目标字段或结构不符时返回 ""
 */
export function jsonStringFieldPrefix(buf, field) {
  let pos = 0;
  const skipSpace = () => { while (pos < buf.length && " \n\r\t".includes(buf[pos])) pos += 1; };
  skipSpace();
  if (pos >= buf.length || buf[pos] !== "{") return "";
  pos += 1;
  for (;;) {
    skipSpace();
    if (pos >= buf.length || buf[pos] === "}") return "";
    if (buf[pos] !== '"') return "";
    const [key, next, ok] = jsonStringAt(buf, pos);
    pos = next;
    if (!ok) return "";
    skipSpace();
    if (pos >= buf.length || buf[pos] !== ":") return "";
    pos += 1;
    skipSpace();
    if (key === field) {
      if (pos >= buf.length || buf[pos] !== '"') return "";
      return jsonStringAt(buf, pos)[0];
    }
    // 跳过该字段的值
    if (pos < buf.length && buf[pos] === '"') {
      pos = jsonStringAt(buf, pos)[1];
    } else {
      while (pos < buf.length && buf[pos] !== "," && buf[pos] !== "}") pos += 1;
    }
    skipSpace();
    if (pos < buf.length && buf[pos] === ",") { pos += 1; continue; }
    return "";
  }
}

/**
 * 订阅一条线程的实时增量。
 *
 * @param {object} p
 * @param {string} p.jwt         有效 JWT（60s；回合内不续期 —— 回合超时上限 360s，
 *                               订阅过期后自然静默，不影响轮询；它同时是
 *                               「上游是否在生成」的证据来源，见文件头）
 * @param {string} p.jamId
 * @param {Function} [p.onDelta]   正文增量 (text) => void
 * @param {Function} [p.onReason]  思考增量 (text) => void
 * @returns {Promise<{close:()=>void, chars:()=>number, snapshot:()=>object}>}
 */
export function subscribeRealtime({
  jwt,
  getToken = null,
  jamId,
  onDelta,
  onReason,
  pingIntervalMs = 25_000,
  reauthIntervalMs = 40_000,
  reconnectMs = 1_500,
}) {
  return new Promise((resolve, reject) => {
    let firstAt = 0;
    let lastAt = 0;
    let chars = 0;
    let llmEvents = 0;
    let hintEvents = 0;
    let open = false;
    let closed = false;
    let settled = false;
    let everOpened = false;
    let stoppedByCaller = false;
    let runEnded = false;
    let runEndStatus = "";
    let turnOutcome = "";
    let sawStep = false;
    let sawDelta = false;
    let currentWs = null;
    let pingTimer = null;
    let reauthTimer = null;
    let reconnectTimer = null;
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
    const streamText = new Map();   // 块 id → 已累计文本
    const toolArgs = new Map();     // 工具 id → 已累计入参
    const startedAt = Date.now();

    const clearConnTimers = () => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (reauthTimer) { clearInterval(reauthTimer); reauthTimer = null; }
    };
    const clearAllTimers = () => {
      clearTimeout(readyTimer);
      clearConnTimers();
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    };

    const mark = () => {
      const now = Date.now();
      if (!firstAt) firstAt = now;
      lastAt = now;
    };
    const emitDelta = (text) => {
      if (!text) return;
      sawDelta = true;
      try { onDelta?.(text); } catch { /* 回调异常不该打断订阅 */ }
    };

    const api = {
      close: () => {
        stoppedByCaller = true;
        closed = true;
        open = false;
        clearAllTimers();
        try { currentWs?.close(); } catch { /* 已关闭 */ }
      },
      chars: () => chars,
      snapshot: () => ({
        chars,
        usage: { ...usage },
        sawDelta,
        firstAt,
        ttftMs: firstAt ? firstAt - startedAt : null,
        // 以下字段供 runTurn 的排队/停滞/结束判定使用（见文件头）：
        //   llmEvents —— 所有 llm-event 帧（含 turn-start）的累计数
        //   hintEvents —— hint 帧计数（表变更提醒，证明隧道与上游仍在活跃）
        //   open      —— 当前连接是否处于 open（error/close 后为 false）
        //   lastAt    —— 最近一次 mark() 的时间（0 = 还没收到）
        //   runEnded / runEndStatus / turnOutcome —— 上游生命周期结束信号
        llmEvents,
        hintEvents,
        open,
        lastAt,
        runEnded,
        runEndStatus,
        turnOutcome,
      }),
    };

    // open 之前先把 resolve 挂上：订阅成功与否不影响 runTurn 的正确性，
    // 真正的失败（首次握手/鉴权）由 error 事件在 10s 握手超时内报出来。
    const readyTimer = setTimeout(() => {
      if (!closed && !settled) {
        settled = true;
        resolve(api);
      }
    }, 1500);
    if (typeof readyTimer.unref === "function") readyTimer.unref();

    const handleMessage = (raw) => {
      let frame;
      try { frame = JSON.parse(String(raw)); } catch { return; }
      if (frame?.type === "hint") {
        hintEvents += 1;
        return;
      }
      if (frame?.type !== "delta") return;
      const delta = frame.delta;
      if (!delta) return;
      if (delta.type === "turn-start") {
        llmEvents += 1;
        mark();
        return;
      }
      if (delta.type === "turn-end") {
        turnOutcome = String(delta.outcome || "");
        mark();
        return;
      }
      if (delta.type === "run-end") {
        runEnded = true;
        runEndStatus = String(delta.status || "");
        mark();
        return;
      }
      if (delta.type !== "llm-event") return;
      const event = delta.event;
      if (!event) return;
      // 任何 llm-event 都是「上游已经开始生成」的证据（含 reasoning-delta /
      // step-start / 将来的未知类型）；正文类事件另由 chars 计数。
      llmEvents += 1;
      const kind = String(event.type || "");
      const id = String(event.id || "");

      switch (kind) {
        case "reasoning-delta": {
          const text = String(event.text || "");
          if (text) { mark(); try { onReason?.(text); } catch { /* noop */ } }
          break;
        }
        case "step-start":
          sawStep = false;
          mark();
          break;
        case "text-delta": {
          const text = String(event.text || "");
          if (!text) break;
          mark();
          streamText.set(id, (streamText.get(id) || "") + text);
          chars += [...text].length;
          emitDelta(text);
          break;
        }
        case "tool-input-start":
          toolArgs.set(id, "");
          break;
        case "tool-input-delta": {
          const text = String(event.text || "");
          if (!text) break;
          const buf = (toolArgs.get(id) || "") + text;
          toolArgs.set(id, buf);
          const visible = jsonStringFieldPrefix(buf, "text");
          if (visible) {
            mark();
            // 入参可能乱序到达：只有「比已发过的更长」时才把多出来的部分发出去
            const n = [...visible].length;
            if (n > chars) {
              emitDelta([...visible].slice(chars).join(""));
              chars = n;
            }
          }
          break;
        }
        case "tool-call": {
          mark();
          const input = event.input;
          if (input && typeof input.text === "string" && input.text) {
            // 最终入参：只补足没被增量覆盖的部分
            const n = [...input.text].length;
            if (n > chars) {
              emitDelta([...input.text].slice(chars).join(""));
              chars = n;
            }
          }
          break;
        }
        case "step-finish":
        case "finish": {
          if (event.usage) {
            // 两者带同一份 usage：只计一次，避免 inputTokens 翻倍
            if (kind === "step-finish") sawStep = true;
            const u = usageFromMap(event.usage);
            if (kind === "step-finish" || !sawStep) {
              for (const k of Object.keys(usage)) usage[k] += u[k] || 0;
            }
          }
          mark();
          break;
        }
        default:
          break;
      }
    };

    const scheduleReconnect = () => {
      if (stoppedByCaller || !everOpened || runEnded || typeof getToken !== "function" || reconnectTimer) return;
      reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (stoppedByCaller || runEnded) return;
        const freshJwt = await Promise.resolve().then(() => getToken()).catch(() => "");
        if (stoppedByCaller || runEnded) return;
        if (!freshJwt) {
          scheduleReconnect();
          return;
        }
        connect(freshJwt);
      }, reconnectMs);
      if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
    };

    const connect = (currentJwt) => {
      if (stoppedByCaller) return;
      clearConnTimers();
      const ws = realtimeSocketFactory
        ? realtimeSocketFactory(REALTIME_URL, { origin: "https://capy.ai", handshakeTimeout: 10_000 })
        : new WebSocket(REALTIME_URL, { origin: "https://capy.ai", handshakeTimeout: 10_000 });
      currentWs = ws;

      ws.on("open", () => {
        if (stoppedByCaller || currentWs !== ws) return;
        open = true;
        everOpened = true;
        ws.send(JSON.stringify({ type: "auth", token: currentJwt }));
        ws.send(JSON.stringify({ type: "subscribe", scopes: [`jam:${jamId}`] }));

        if (pingIntervalMs > 0 && typeof ws.ping === "function") {
          pingTimer = setInterval(() => {
            if (stoppedByCaller || ws.readyState !== 1) return;
            try { ws.ping(); } catch { /* noop */ }
          }, pingIntervalMs);
          if (typeof pingTimer.unref === "function") pingTimer.unref();
        }
        if (reauthIntervalMs > 0 && typeof getToken === "function") {
          reauthTimer = setInterval(async () => {
            if (stoppedByCaller || ws.readyState !== 1) return;
            const nextJwt = await Promise.resolve().then(() => getToken()).catch(() => "");
            if (stoppedByCaller || !nextJwt || ws.readyState !== 1) return;
            try { ws.send(JSON.stringify({ type: "auth", token: nextJwt })); } catch { /* noop */ }
          }, reauthIntervalMs);
          if (typeof reauthTimer.unref === "function") reauthTimer.unref();
        }

        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          resolve(api);
        }
      });

      ws.on("error", (err) => {
        if (currentWs !== ws) return;
        open = false;
        clearConnTimers();
        if (!everOpened && !settled) {
          settled = true;
          closed = true;
          clearAllTimers();
          reject(new Error(`realtime 连接失败：${err?.message || err}`));
        }
      });

      ws.on("close", () => {
        if (currentWs !== ws) return;
        open = false;
        clearConnTimers();
        if (stoppedByCaller || runEnded) {
          closed = true;
          return;
        }
        if (everOpened && typeof getToken === "function") {
          scheduleReconnect();
        } else {
          closed = true;
        }
      });

      ws.on("message", handleMessage);
    };

    connect(jwt);
  });
}

/**
 * 供 runTurn 的 openRealtime 选项使用：按需换票 + 订阅，并把 runTurn 的增量回调接上。
 *
 * ★ 回调必须在这里接通：runTurn 只传 `openRealtime`，如果这里不把
 *   onDelta/onReason 交给 subscribeRealtime，就会出现「订阅成功、事件也到了、
 *   但一个字都没往外发」的假流式 —— 流式响应要等到 committed 才有内容，
 *   而日志里一切正常。这正是「接了线但没通」的那类缺陷。
 */
export function realtimeOpener(session, { onDelta, onReason } = {}) {
  return async (jamId) => {
    const getToken = () => session.token();
    const jwt = await getToken();
    return subscribeRealtime({ jwt, getToken, jamId, onDelta, onReason });
  };
}
