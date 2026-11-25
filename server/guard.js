import { apiKeyConfigured, verifyApiKey } from "../config/settings-store.js";

/**
 * API Key 鉴权 + JSON 安全头（console-frontend-design §5.3 / 后端 §11.0）。
 *
 * - 写操作同源校验已按用户要求移除（2026-10-27）：反代域名等
 *   与非浏览器客户端不再被 403 拦截，安全边界由 API Key / 面板登录承担。
 * - 鉴权：控制面只认**单一**网关密钥（env GATEWAY_API_KEY 优先，否则 config 哈希），
 *   要求 Bearer / X-Gateway-Api-Key / SSE ?key=（query key 禁止写入任何日志）。
 *   面板里建的多 API Key 属于 `/v1/*` 数据面凭据，不授予 `/api/*` 权限；
 *   它在更早的 unconfiguredAccessGate 里被直接拒绝（见 server/http-server.js）。
 */

/** 提取请求携带的网关 key（header 两通道 + SSE query 通道） */
export function extractCandidateKey(req, searchParams) {
  const header = req.headers["x-gateway-api-key"];
  if (header) return String(header);
  const auth = req.headers.authorization;
  if (auth && /^bearer\s+/i.test(auth)) return String(auth).replace(/^bearer\s+/i, "").trim();
  // SSE 兼容通道（EventSource 环境）；该值禁止入日志——本函数不返回任何日志形态
  const queryKey = searchParams.get("key");
  if (queryKey) return queryKey;
  return null;
}

/**
 * 统一守卫。返回 null（放行）或 { status, body }。
 * @param opts { writeOp: boolean, sse: boolean, envKey, config,
 *               panelAuthenticated: boolean, panelLoginAvailable: boolean }
 *
 * 只认单一网关密钥（apiKeyConfigured）；多 API Key 不进这里 ——
 * 它在 handleApi 的 unconfiguredAccessGate 之前就被拒绝，见 http-server.js。
 */
export function guard(req, searchParams, opts) {
  const { writeOp, sse = false, envKey, config, panelAuthenticated = false, panelLoginAvailable = false } = opts;

  // 写操作 / SSE 的同源校验已移除（用户要求）：鉴权仍由下方 API Key / 面板会话承担。

  // 面板登录会话已通过 → 无需再校验网关 API Key
  if (panelAuthenticated) return null;

  // 鉴权
  if (apiKeyConfigured(config, envKey)) {
    const candidate = extractCandidateKey(req, searchParams);
    if (candidate == null || !verifyApiKey(candidate, config, envKey)) {
      return {
        status: 401,
        body: {
          ok: false,
          error: {
            code: "unauthorized",
            // 文案要与实际可用的凭据一致：面板登录开着时，登录同样能过这道门。
            message: panelLoginAvailable ? "需要网关 API Key 或面板登录" : "需要网关 API Key",
          },
        },
      };
    }
  }
  return null;
}

/** /api/* JSON 响应公共头 */
export function apiHeaders(extra = {}) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  };
}
