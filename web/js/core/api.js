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

/**
 * 网关密钥在 sessionStorage 里的键。
 *
 * ★ 必须与 `web/js/main.js` 的 `promptGatewayKey()` **写的是同一个键**。
 *
 * ── 2026-11-27 事故（批 K）
 *   这里原来写的是 `"fwg-gateway-key"` —— 全仓**没有任何代码写入这个键**，
 *   而密钥弹窗写的是 `"gatewayKey"`。于是「只用环境变量 GATEWAY_API_KEY、
 *   没开面板登录」的部署里，用户输入正确密钥后新版页面全部 401：
 *   取值为 null → 不带任何凭据 → 控制面守卫拒绝。
 *   两套键名就是这次事故的形状，所以只认 `gatewayKey`，不做双读兼容。
 *
 * ── 为什么同时换掉了请求头
 *   原来发的是 `x-api-key`，那是**数据面**（/v1/*）客户端的头，控制面守卫
 *   `server/guard.js::extractCandidateKey` 只认 `Authorization: Bearer` /
 *   `x-gateway-api-key` / SSE 的 `?key=`。旧数据层 web/js/api.js 一直发 Bearer，
 *   所以旧页面正常、新页面 401。这里改回 Bearer，与旧数据层和本文件头注释
 *   「行为必须与旧 api.js 完全一致」的要求对齐。
 */
const KEY_STORAGE = "gatewayKey";

/** 取 sessionStorage：隐私模式下**访问这个属性本身**就可能抛（Safari），故包一层。 */
function defaultKeyStorage() {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * 取当前网关密钥并组鉴权头（唯一出口）。
 *
 * 所有控制面请求（REST 与 SSE）都必须经过这里 —— 两套取值/两套头名正是
 * 这次「输入正确密钥仍然 401」的成因。
 *
 * @param {Storage|null} [storage] 可注入（测试）；默认当前会话的 sessionStorage
 * @param {object} [extra] 额外的头（Accept 之类），鉴权头叠加在上面
 * @returns {object} 没有密钥 / storage 不可用时返回 extra 的浅拷贝（不带头，也不抛）
 */
export function gatewayAuthHeaders(storage = defaultKeyStorage(), extra = {}) {
  const headers = { ...extra };
  try {
    const key = storage ? storage.getItem(KEY_STORAGE) : null;
    if (key) headers.Authorization = `Bearer ${key}`;
  } catch { /* sessionStorage 不可用时静默跳过（隐私模式） */ }
  return headers;
}

/**
 * 只给**同源**请求叠网关鉴权头（批 K 返工第 4 条）。
 *
 * ── 为什么需要（契约保护，不是修现有 bug）
 *   全仓目前没有任何绝对 URL 的调用点，但 `apiGet/apiSend/subscribeSse` 与两个
 *   第三方 SDK shim 都是「谁调就带谁的头」。将来（或 SDK 改写逻辑出错时）只要
 *   有一个 `fetch("https://other-origin/...")` 走这条通道，`Authorization:
 *   Bearer <网关密钥>` 就会**外泄给第三方域** —— 这是密钥泄漏的形状，不是
 *   性能问题。所以把「同源才带」写成一个单点，所有补头处统一走它。
 *
 * ── 判定口径
 *   · 相对路径（`/api/...`、`api/...`）→ 以 `location.href` 解析后必然同源；
 *   · 绝对 URL → 比 `origin`（协议 + 主机 + 端口），不一致就不带；
 *   · 解析失败 / 没有 location（Node 测试）→ **不带**（fail closed）。
 *
 * @param {string|URL} url 目标地址（相对或绝对）
 * @param {object} [headers] 基础头（会被浅拷贝，不改实参）
 * @param {Storage|null} [storage] 可注入（测试）
 * @returns {object} 同源 → 叠 `Authorization`；否则原样返回基础头
 */
export function withGatewayAuth(url, headers = {}, storage = defaultKeyStorage()) {
  let sameOrigin = false;
  try {
    const target = new URL(String(url), globalThis.location?.href);
    sameOrigin = target.origin === globalThis.location?.origin;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin) return { ...headers };
  return gatewayAuthHeaders(storage, headers);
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
  const res = await fetch(path, { headers: withGatewayAuth(path, JSON_HEADERS), cache: "no-store" });
  return (await parseEnvelope(res))?.data;
}

export async function apiSend(method, path, payload) {
  const res = await fetch(path, {
    method,
    headers: withGatewayAuth(path, JSON_HEADERS),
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
 * ── 2026-11-27 返工（审查 P1-1）：给调用方两个「停止」的钩子
 *   原实现只有「401 停止」，其余非 2xx 一律 `throw → onError → 退避重连`。
 *   对**终态一次性**的流（OAuth flow：服务端把「重放终态并关闭」当正常 200 建连，
 *   随后流结束）这会变成无限循环：每次建连成功都把 backoff 重置回 1s →
 *   约 1 次/秒打已鉴权的接口，直到关标签页。旧 EventSource 版在 `onerror` 里
 *   `close()` 就停了，所以这是换实现引入的回归。
 *
 *   现在把「要不要继续」交给调用方判断（通用函数里不写死任何业务语义）：
 *     · `onStatus(status)`  —— 拿到**非 2xx** 响应时调；返回 `false` → 停止且不再重连
 *     · `onEvent(...)` 返回 `false` —— 收到终态事件后由调用方叫停
 *   两者都不返回 false 时，行为与改前逐字一致（系统日志页那条流不受影响）。
 *
 * @param {string} url
 * @param {object} [handlers]
 * @param {Function} [handlers.onOpen]
 * @param {Function} [handlers.onEvent] (eventName, data, id) → 返回 false 表示「到此为止」
 * @param {Function} [handlers.onError]
 * @param {Function} [handlers.onStatus] (status) → 返回 false 表示「不要重连」
 * @param {number} [handlers.maxLifetimeMs] 订阅寿命上限（到期自己停）。默认不限；
 *   一次性流（OAuth）应传服务端 flow TTL（`FLOW_TTL_MS = 5min`），
 *   避免服务端语义变化时再次退化成永久轮询。
 * @returns {{abort: Function}} —— 页面 destroy 时必须调用
 */
export function subscribeSse(url, handlers = {}) {
  const controller = new AbortController();
  let lastEventId = 0;
  let stopped = false;
  let backoffMs = 1000;
  const startedAt = Date.now();
  const maxLifetimeMs = Number(handlers.maxLifetimeMs) > 0 ? Number(handlers.maxLifetimeMs) : 0;

  /** 停止：不再重连、不再产生新请求。幂等。 */
  function stop() {
    stopped = true;
    controller.abort();
  }

  /** 寿命上限：到点自己停（不在循环中途，下一轮开始前判定，避免打断正在读的流）。 */
  function lifetimeExpired() {
    return maxLifetimeMs > 0 && Date.now() - startedAt >= maxLifetimeMs;
  }

  async function connect() {
    while (!stopped) {
      if (lifetimeExpired()) { stop(); return; }
      try {
        const sep = url.includes("?") ? "&" : "?";
        const target = lastEventId > 0 ? `${url}${sep}lastEventId=${lastEventId}` : url;
        // ★ SSE 也必须走同一个取值函数（批 K）：控制面守卫对 SSE 同样校验，
        //   而 fetch 流式读支持自定义头 —— 密钥放头里，不进 URL/日志。
        //   这里不套 JSON 头：Content-Type: application/json 对 GET 的 SSE 没有意义。
        // ★ 返工第 4 条：只在同源时带 Authorization（外域绝对 URL 不外泄密钥）。
        const headers = withGatewayAuth(target, { Accept: "text/event-stream" });
        if (lastEventId > 0) headers["Last-Event-ID"] = String(lastEventId);
        const res = await fetch(target, { headers, signal: controller.signal, cache: "no-store" });
        if (res.status === 401) {
          const err = new Error("需要网关 API Key");
          err.status = 401;
          handlers.onError?.(err);
          stopped = true;
          return;
        }
        if (!res.ok || !res.body) {
          // 先问调用方：这类响应还要不要重连（404/410 的「flow 已不存在」就不该）。
          const keepGoing = handlers.onStatus?.(res.status);
          if (keepGoing === false) { stop(); return; }
          throw new Error(`SSE HTTP ${res.status}`);
        }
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
                // ★ 终态事件由调用方返回 false 叫停（OAuth 的 success/failed/timeout）
                if (handlers.onEvent?.(eventName, data, eventId) === false) {
                  stop();
                  return;
                }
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

  return { abort: stop };
}
