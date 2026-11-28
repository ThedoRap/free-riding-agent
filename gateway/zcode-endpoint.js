import { directFetch } from "../net/direct-fetch.js";
import { logWarn } from "./logbuf.js";

/**
 * ZCode 服务端下发的**端点映射**（ProviderEndpointRoutingService）。
 *
 * ── 为什么必须跟随 ──────────────────────────────────────────
 * ZCode 3.7+ 客户端周期性取 `GET {zcodeApiBase}/api/v1/agent/configs`，按响应里
 * `data.proxyEndpoint.mapping` 的 `from → to` 表改写推理请求地址。2026-08-19 起
 * 服务端把 coding-plan 的 Anthropic 端点从开放平台改写到 ZCode 自己的网关：
 *
 *   https://open.bigmodel.cn/api/anthropic/v1/messages
 *     → https://zcode.z.ai/api/v1/ultra/anthropic/v1/messages   (X-Zcode-Authorization)
 *
 * **打旧端点会静默降级**：请求照样 200，但前缀缓存命中率塌到 0~20% 且呈随机形态
 * （2026-10-25/26 实测：同一字节级相同的体连发 12 次仅命中 1 次，真实多轮对话
 * 12 轮仅命中 2 次）。这正是「有时命中有时不」的根因 —— 不是协议层写法，而是端点不对。
 *
 * 表由服务端控制、可能随时增减，因此解析保持通用（不硬编码 ultra）。
 *
 * ── fail-open ───────────────────────────────────────────────
 * 拉取/解析失败一律保留上一份快照（或退回原 URL）：改写是「上游说了才做」的
 * 优化，永远不能变成网关自造的故障。
 */

const AGENT_CONFIGS = "https://zcode.z.ai/api/v1/agent/configs";
const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_COOLDOWN_MS = 30_000;
const MAX_ENTRIES = 256;

/** url → { url, authHeader, expiresAt }；authHeader 是映射给的目标鉴权头名。 */
const snapshots = new Map();
let lastFailureAt = 0;

/** 规范化请求 URL 作为查表键：scheme/host 小写、缺省 443、path 去尾斜杠、丢 query。 */
function routingKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    u.hash = "";
    u.search = "";
    let path = u.pathname.replace(/\/+$/, "");
    if (!path) path = "/";
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return null;
  }
}

/**
 * 取映射表（带 TTL 缓存）。credential 用账号的 API key（与官方客户端 sourceHeaders 同口径）。
 * 同一凭据只保留一份快照；失败后有冷却，避免每次请求都打一次配置接口。
 */
async function loadMapping(credential, meta = {}) {
  const cacheKey = String(credential || "").slice(-16) || "__anon__";
  const cached = snapshots.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached;
  if (!credential) return null;
  if (Date.now() - lastFailureAt < FAILURE_COOLDOWN_MS) return cached || null;

  try {
    const res = await directFetch(AGENT_CONFIGS, {
      method: "GET",
      headers: {
        "x-api-key": credential,
        "User-Agent": "ZCode/3.16.2",
        "X-ZCode-App-Version": "3.16.2",
        "X-Title": "Z Code@cli",
        "HTTP-Referer": "https://zcode.z.ai/",
        ...(meta.deviceId ? { "X-Device-Mid": String(meta.deviceId) } : {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`agent-configs HTTP ${res.status}`);
    const json = await res.json().catch(() => null);
    const list = json?.data?.proxyEndpoint?.mapping;
    if (!Array.isArray(list) || list.length === 0) throw new Error("empty mapping");
    if (list.length > MAX_ENTRIES) throw new Error("too many mappings");

    const table = new Map();
    for (const entry of list) {
      const from = routingKey(entry?.from);
      const to = routingKey(entry?.to);
      if (!from || !to) continue;
      table.set(from, { url: String(entry.to), authHeader: String(entry.zcodeAuthorizationHeader || "X-Zcode-Authorization") });
    }
    const snap = { table, expiresAt: Date.now() + SUCCESS_TTL_MS };
    snapshots.set(cacheKey, snap);
    return snap;
  } catch (err) {
    lastFailureAt = Date.now();
    logWarn("gateway", `[ZCode] 端点映射拉取失败（保持原端点）：${String(err?.message || err).slice(0, 120)}`);
    return cached || null;
  }
}

/**
 * 按映射改写上游 URL。返回 `{ url, authHeader }`；无映射/失败时返回原 URL
 * （authHeader 为 null，调用方保持原有鉴权头）。
 */
export async function routeZcodeUrl(rawUrl, credential, meta = {}) {
  const snap = await loadMapping(credential, meta);
  if (!snap) return { url: rawUrl, authHeader: null };
  const hit = snap.table.get(routingKey(rawUrl));
  if (!hit) return { url: rawUrl, authHeader: null };
  return { url: hit.url, authHeader: hit.authHeader };
}

/** 测试/探针用：清空快照。 */
export function resetZcodeEndpointCache() {
  snapshots.clear();
  lastFailureAt = 0;
}
