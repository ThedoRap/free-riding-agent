/**
 * 面板访问地址推导（2026-11-04）。
 *
 * ── 为什么不能硬编码 127.0.0.1:<port> ─────────────────────────────
 * 管理台是浏览器页面，用户可能通过三种方式打开：
 *   ① 本机 http://127.0.0.1:8790/
 *   ② 服务器 IP http://113.105.62.16:8790/
 *   ③ 反向代理 https://gw.example.com/（Nginx/Caddy 反代到 127.0.0.1:8790）
 * 硬编码 127.0.0.1 时，② ③ 两种场景下页面上给的「Base URL」是错的——
 * 用户复制到客户端后连的是自己这台机器，必然失败，而且报错是
 * ECONNREFUSED，看不出是地址问题。
 *
 * ── 为什么用 location.origin 而不是 status.service.host/port ─────
 * 服务端知道的是**自己监听**的地址（0.0.0.0:8790），不是用户能连到的地址。
 * 反代场景下两者完全不同（外网 443 ↔ 内网 8790）。浏览器视角的 origin
 * 才是唯一可靠的「用户能连到的地址」。
 *
 * 唯一例外：面板从 file:// 打开或以非 HTTP 方式嵌入时 location.origin 是
 * "null"，此时退回服务端给的端口（至少比写死 127.0.0.1 更接近真实）。
 */

/** 当前页面所在 origin；无法确定时返回 "" */
function currentOrigin() {
  try {
    const origin = String(globalThis.location?.origin || "");
    if (!origin || origin === "null") return "";
    // 只接受 http/https：file:// 打开时 protocol 是 "file:"，origin 也是 "null"，
    // 上面已经过滤；这里再兜一层，避免 blob:/data: 之类的诡异来源。
    if (!/^https?:$/.test(globalThis.location.protocol)) return "";
    return origin.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * 网关的对外 Base URL（不含 /v1）。
 * @param {number|string} [port] 服务端监听端口，仅在无法从浏览器推断时作兜底。
 */
export function gatewayBaseUrl(port) {
  const origin = currentOrigin();
  if (origin) return origin;
  return port ? `http://127.0.0.1:${port}` : "";
}

/** OpenAI 兼容 Base URL（含 /v1）。 */
export function gatewayOpenAIBaseUrl(port) {
  const base = gatewayBaseUrl(port);
  return base ? `${base}/v1` : "";
}

/** Anthropic 兼容 Base URL（不含 /v1，客户端会自行拼 /v1/messages）。 */
export function gatewayAnthropicBaseUrl(port) {
  return gatewayBaseUrl(port);
}

/**
 * 该地址是否需要提醒用户「这是本机回环地址」。
 * 本机打开面板时无需提醒；通过服务器 IP / 域名打开时，如果推导结果仍是
 * 127.0.0.1（理论上不会，属于防御），就该提示。
 */
export function isLoopbackBaseUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(String(url || ""));
}
