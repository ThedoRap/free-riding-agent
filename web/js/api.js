/**
 * api.js — 前端唯一 fetch 出口（REST 与 SSE）。
 * SSE 使用 fetch + ReadableStream 手工解析，支持 Authorization 头与断线重连。
 */

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code || `HTTP ${status}`);
    this.status = status;
    this.code = code || "error";
  }
}

let gatewayKey = null;

export function setGatewayKey(key) {
  gatewayKey = key || null;
}

function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (gatewayKey) headers.Authorization = `Bearer ${gatewayKey}`;
  return headers;
}

async function parseEnvelope(res) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    // 204 / 非 JSON
  }
  if (!res.ok) {
    const code = body?.error?.code || `http_${res.status}`;
    const message = body?.error?.message || `请求失败（HTTP ${res.status}）`;
    throw new ApiError(res.status, code, message);
  }
  return body;
}

export async function apiGet(path) {
  const res = await fetch(path, { headers: authHeaders(), cache: "no-store" });
  return (await parseEnvelope(res))?.data;
}

export async function apiSend(method, path, payload) {
  const res = await fetch(path, {
    method,
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (res.status === 204) return null;
  return (await parseEnvelope(res))?.data;
}

export const apiPost = (path, payload) => apiSend("POST", path, payload);
export const apiPut = (path, payload) => apiSend("PUT", path, payload);
export const apiDelete = (path, payload) => apiSend("DELETE", path, payload);

/**
 * 取二进制响应（登录画面帧）。
 *
 * 不能用 `<img src="…">`：那条通道带不上 Authorization 头，配置了网关
 * API Key 时会被守卫判 401。这里走 fetch + 同一套鉴权头，拿到 Blob 后由
 * 调用方转成 objectURL 显示，并在换帧时主动 revoke。
 */
export async function apiBlob(path) {
  const res = await fetch(path, { headers: authHeaders(), cache: "no-store" });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const code = body?.error?.code || `http_${res.status}`;
    throw new ApiError(res.status, code, body?.error?.message || `请求失败（HTTP ${res.status}）`);
  }
  return res.blob();
}

/**
 * SSE 订阅器（fetch 流式读）。
 * @returns { abort() } —— 页面 destroy 时必须调用
 */
export function subscribeSse(url, handlers = {}) {
  const controller = new AbortController();
  let lastEventId = 0;
  let stopped = false;
  let backoffMs = 1000;

  async function connect() {
    while (!stopped) {
      try {
        const sep = url.includes("?") ? "&" : "?";
        const target = lastEventId > 0 ? `${url}${sep}lastEventId=${lastEventId}` : url;
        const headers = authHeaders({ Accept: "text/event-stream" });
        if (lastEventId > 0) headers["Last-Event-ID"] = String(lastEventId);
        const res = await fetch(target, { headers, signal: controller.signal, cache: "no-store" });
        if (res.status === 401) {
          handlers.onError?.(new ApiError(401, "unauthorized", "需要网关 API Key"));
          stopped = true;
          return;
        }
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
        handlers.onOpen?.();
        backoffMs = 1000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let eventName = "message";
        let dataLines = [];
        let eventId = null;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, "");
            buffer = buffer.slice(idx + 1);
            if (line === "") {
              if (dataLines.length > 0) {
                const dataText = dataLines.join("\n");
                if (eventId != null) {
                  const parsed = Number(eventId);
                  if (Number.isFinite(parsed)) lastEventId = parsed;
                }
                let data = null;
                try {
                  data = JSON.parse(dataText);
                } catch {
                  data = dataText;
                }
                handlers.onEvent?.(eventName, data, eventId);
              }
              eventName = "message";
              dataLines = [];
              eventId = null;
            } else if (line.startsWith(":")) {
              // 心跳
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            } else if (line.startsWith("id:")) {
              eventId = line.slice(3).trim();
            }
          }
        }
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        handlers.onError?.(err);
      }
      if (stopped) return;
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 8000);
    }
  }

  connect();

  return {
    abort() {
      stopped = true;
      controller.abort();
    },
  };
}

export { gatewayKey as currentGatewayKey };
