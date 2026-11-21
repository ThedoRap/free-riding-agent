/**
 * 新前端 core：数据访问层（task-15 阶段 A）
 *
 * ── 为什么不直接改 web/js/api.js
 * 旧 index.html 仍指向旧 main.js，13 页里 10 页还在跑旧实现。
 * 改旧 api.js 会影响那些页。所以新 core 独立，逐页切换时新页面 import 这里。
 *
 * ── 行为必须与旧 api.js 完全一致
 * 后端信封 { ok, data }，apiGet 只返回 data；非 2xx 抛错（带 status / payload）。
 * 这些行为旧页面依赖（错误提示走 toast.error(errorMessage(err))），
 * 不一致会导致「切换后错误提示消失」这类静默退化。
 */

const JSON_HEADERS = { "Content-Type": "application/json" };

/** 网关 Key：仅当用户在设置里配了 Key 且面板把它存进 sessionStorage 时才带 */
const KEY_STORAGE = "fwg-gateway-key";

function authHeaders(extra = {}) {
  const h = { ...JSON_HEADERS, ...extra };
  try {
    const k = sessionStorage.getItem(KEY_STORAGE);
    if (k) h["x-api-key"] = k;
  } catch { /* sessionStorage 不可用时静默跳过（隐私模式） */ }
  return h;
}

/**
 * 把 HTTP 状态码翻成人话（2026-11-21）。
 *
 * ── 修的是什么（审查实测）
 *   后端没带 error.message 时，toast 直接显示「HTTP 500」「响应不是 JSON（HTTP 502）」
 *   —— 用户看不懂，也不知道该做什么。
 *
 * ── 取舍
 *   只在**没有后端文案**时兜底。后端给了 message 就优先用它
 *   （那通常是具体的「哪个字段不合法」这类有用信息）。
 *   ★ 保留状态码在括号里 —— 报障时用户能把它贴出来，去掉反而更难定位。
 */
function humanizeStatus(status) {
  const map = {
    400: "请求参数有误",
    401: "未登录或登录已过期，请重新登录",
    403: "没有权限执行这个操作",
    404: "请求的资源不存在（可能是版本不匹配，试试刷新页面）",
    409: "数据冲突，请刷新后重试",
    413: "请求内容过大",
    422: "提交的内容未通过校验",
    429: "请求太频繁，请稍后重试",
    500: "服务内部错误，请稍后重试（详情见「系统日志」）",
    502: "网关连不上上游服务，请检查出网通道",
    503: "服务暂时不可用，可能正在重启",
    504: "上游响应超时，请稍后重试",
  };
  const base = map[status] || (status >= 500 ? "服务异常，请稍后重试" : "请求失败");
  return `${base}（HTTP ${status}）`;
}

async function parseEnvelope(res) {
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch {
      /**
       * ★ 2026-11-21：非 JSON 响应要单独说明，不能笼统说「请求失败」。
       *
       * 两种真实场景诊断价值完全不同：
       *   · 2xx + 非 JSON → 代理/网关返回了 HTML（登录页、维护页），
       *     说明请求没到达应用（审查实测的回归：原来会显示「请求失败（HTTP 200）」，
       *     自相矛盾且丢了「格式坏了」这个信息）。
       *   · 5xx + 非 JSON → 上游挂出错误页，不是应用主动返回的错误。
       */
      const base = humanizeStatus(res.status);
      throw new Error(res.ok
        ? `${base}，但返回的不是 JSON（可能被代理/维护页拦截）`
        : `${base}，且返回内容不是 JSON`);
    }
  }
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || humanizeStatus(res.status);
    const err = new Error(msg);
    err.status = res.status;
    err.payload = json;
    throw err;
  }
  return json;
}

export async function apiGet(path) {
  const res = await fetch(path, { headers: authHeaders(), cache: "no-store" });
  return (await parseEnvelope(res))?.data;
}

export async function apiSend(method, path, payload) {
  const res = await fetch(path, {
    method,
    headers: authHeaders(),
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (res.status === 204) return null;
  return (await parseEnvelope(res))?.data;
}

export const apiPost = (path, payload) => apiSend("POST", path, payload);
export const apiPut = (path, payload) => apiSend("PUT", path, payload);
export const apiDelete = (path, payload) => apiSend("DELETE", path, payload);

/** 错误消息归一：页面统一 toast.error(errorMessage(err)) */
export function errorMessage(err) {
  if (!err) return "未知错误";
  if (typeof err === "string") return err;
  return err.message || String(err);
}

/**
 * SSE 订阅器（fetch 流式读）—— 从旧 web/js/api.js L81-164 逐字搬入 core。
 *
 * ── 为什么搬进 core 而不是让新页面 import 旧 api.js
 * 新页面统一走 core/api.js（旧 api.js 里还有 gatewayKey 等旧机制）。
 * 混用会让新页面同时依赖两套 api 模块，边界不清。
 * 逐字搬入 core 是最小改动：行为（重连 / lastEventId / 心跳 / backoff）完全一致。
 *
 * @returns {{abort: Function}} —— 页面 destroy 时必须调用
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
          const err = new Error("需要网关 API Key");
          err.status = 401;
          handlers.onError?.(err);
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
