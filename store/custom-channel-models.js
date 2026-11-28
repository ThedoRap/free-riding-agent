import { directFetch } from "../net/direct-fetch.js";
import { checkOutboundUrl } from "../net/safe-fetch.js";
/**
 * 从自定义渠道的上游拉取模型列表。
 *
 * 两种协议的 /models 端点形态不同：
 *   - OpenAI 形：Authorization: Bearer <key>，GET {base}/models
 *   - Anthropic 形：x-api-key + anthropic-version，GET {base}/models
 * 上游可能没有 /models（部分自建网关只实现 chat/completions），
 * 因此失败时返回明确的错误原因，由前端提示用户手动填写模型 id。
 *
 * 出站安全：复用 safe-fetch 的守卫（仅 http/https，拒绝本地/私有/保留地址）。
 */

const TIMEOUT_MS = 15_000;

/** 规范化 baseUrl：去掉尾部斜杠与已带的 /messages、/chat/completions 后缀。 */
export function normalizeModelBase(baseUrl) {
  let base = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (base.endsWith("/chat/completions")) base = base.slice(0, -"/chat/completions".length);
  if (base.endsWith("/messages")) base = base.slice(0, -"/messages".length);
  return base;
}

function authHeaders(protocol, apiKey, auth, authHeader = "") {
  const headers = { Accept: "application/json" };
  if (!apiKey) return headers;
  const customHeader = String(authHeader || "").trim();
  if (auth === "custom" && customHeader) {
    if (protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
    headers[customHeader] = apiKey;
    return headers;
  }
  if (protocol === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (auth === "bearer") headers.Authorization = `Bearer ${apiKey}`;
    else headers["x-api-key"] = apiKey;
    return headers;
  }
  if (auth === "x-api-key") headers["x-api-key"] = apiKey;
  else headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/** 从各种 /models 响应形态里抽出模型 id 列表。 */
function extractModelIds(json) {
  // OpenAI: { data: [{ id }] }；Anthropic: { data: [{ id }] }；
  // 也有网关直接返回 [{ id }] 或 { models: [...] }
  const list = Array.isArray(json?.data) ? json.data
    : Array.isArray(json?.models) ? json.models
    : Array.isArray(json) ? json
    : [];
  const ids = [];
  for (const item of list) {
    const id = typeof item === "string" ? item : item?.id ?? item?.name;
    if (typeof id === "string" && id.trim()) ids.push(id.trim());
  }
  return [...new Set(ids)];
}

/**
 * 解析该自定义渠道应使用的出网通道 fetcher。
 *
 * 与聊天链路同口径（gateway/upstream.js 的 resolveChatRelay）：渠道绑定的
 * 中继优先，其次全局默认中继，最后直连。中继未启用 / 不可读 / 是演示数据
 * 时一律回落到直连，错误在请求层显形。
 *
 * @param {string|null} relayId 渠道绑定的中继
 * @param {string|null} globalRelayId 设置页的全局默认中继（可选）
 */
async function resolveCustomFetch(relayId, globalRelayId = null) {
  const id = String(relayId || globalRelayId || "").trim();
  if (!id) return (u, init) => directFetch(u, init);
  try {
    const { getRelay } = await import("./relays-store.js");
    const { relayFetch } = await import("../relays/client.js");
    const relay = await getRelay(id);
    if (relay && relay.enabled !== false && relay.mock !== true) {
      return (u, init) => relayFetch(relay, u, init);
    }
  } catch {
    // 中继存储不可读：回落直连
  }
  return (u, init) => directFetch(u, init);
}

/**
 * 拉取模型列表。
 * 出站守卫由 directFetch 内部的 safe-fetch 负责（仅 http/https、拒绝本地/私有/保留地址；
 * NODE_ENV=test 时对本地 mock 放行）。这里只做一次前置格式校验，便于给出明确报错。
 * @returns {Promise<{ ok: true, models: string[] } | { ok: false, error: string }>}
 */
export async function fetchRemoteModels({ baseUrl, protocol = "openai", auth = "bearer", authHeader = "", apiKey = null, relayId = null, globalRelayId = null } = {}) {
  const base = normalizeModelBase(baseUrl);
  if (!base) return { ok: false, error: "缺少 baseUrl" };

  const check = checkOutboundUrl(base, { allowPrivateBypass: process.env.NODE_ENV === "test" });
  if (!check.ok) return { ok: false, error: check.reason || "baseUrl 不合法" };

  const url = `${base}/models`;
  const doFetch = await resolveCustomFetch(relayId, globalRelayId);
  let res;
  try {
    res = await doFetch(url, {
      method: "GET",
      headers: authHeaders(protocol === "anthropic" ? "anthropic" : "openai", apiKey, auth, authHeader),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/abort|timeout/i.test(msg)) return { ok: false, error: `连接上游超时（>${TIMEOUT_MS / 1000}s）` };
    if (/ENOTFOUND|EAI_AGAIN|dns/i.test(msg)) return { ok: false, error: "域名解析失败，请检查 Base URL" };
    if (/ECONNREFUSED/i.test(msg)) return { ok: false, error: "连接被拒绝，请检查 Base URL 与端口" };
    return { ok: false, error: `无法连接上游：${msg.slice(0, 120)}` };
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: "鉴权失败（401/403），请检查 API Key 与鉴权方式" };
  }
  if (res.status === 404) {
    return { ok: false, error: "上游没有 /models 端点，请手动填写模型 id" };
  }
  if (!res.ok) {
    return { ok: false, error: `上游返回 HTTP ${res.status}，可手动填写模型 id` };
  }

  let json = null;
  try {
    json = await res.json();
  } catch {
    return { ok: false, error: "上游 /models 返回的不是 JSON，请手动填写模型 id" };
  }
  const models = extractModelIds(json);
  if (models.length === 0) {
    return { ok: false, error: "上游 /models 未返回任何模型，请手动填写模型 id" };
  }
  return { ok: true, models };
}

/**
 * 测试单把 API Key 是否可用。
 *
 * 多 key 渠道最容易出问题的地方就是「不知道哪一把失效了」——只测第一把无法定位。
 * 这里用该 key 真实请求一次上游 /models：能通过鉴权即 key 有效。
 * 不发送业务请求（不消耗 token），也不落盘。
 *
 * 出站安全与 fetchRemoteModels 一致：复用 safe-fetch 守卫
 * （仅 http/https，拒绝 localhost、环回、私有与保留地址）。
 *
 * @returns {Promise<{ok:true, models:number} | {ok:false, error:string}>}
 */
export async function testCustomChannelKey({ baseUrl, protocol = "openai", auth = "bearer", authHeader = "", apiKey, relayId = null, globalRelayId = null } = {}) {
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, error: "这把 key 是空的" };
  const base = normalizeModelBase(baseUrl);
  if (!base) return { ok: false, error: "缺少 Base URL" };

  const check = checkOutboundUrl(base, { allowPrivateBypass: process.env.NODE_ENV === "test" });
  if (!check.ok) return { ok: false, error: check.reason || "baseUrl 不合法" };

  // 测试也要走与聊天相同的出网通道：否则「测试通过但聊天连不上」的分裂会出现
  // （被墙的上游直连测不通，但配了中继后其实可用；反之亦然）。
  const doFetch = await resolveCustomFetch(relayId, globalRelayId);
  let res;
  try {
    res = await doFetch(`${base}/models`, {
      method: "GET",
      headers: authHeaders(protocol === "anthropic" ? "anthropic" : "openai", key, auth, authHeader),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/abort|timeout/i.test(msg)) return { ok: false, error: `连接上游超时（>${TIMEOUT_MS / 1000}s）` };
    if (/ENOTFOUND|EAI_AGAIN|dns/i.test(msg)) return { ok: false, error: "域名解析失败" };
    if (/ECONNREFUSED/i.test(msg)) return { ok: false, error: "连接被拒绝" };
    return { ok: false, error: `无法连接上游：${msg.slice(0, 120)}` };
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: `Key 无效或已失效（HTTP ${res.status}）` };
  }
  if (res.status === 429) return { ok: false, error: "Key 有效但被限流（HTTP 429）" };
  if (!res.ok) return { ok: false, error: `上游返回 HTTP ${res.status}` };

  let json = null;
  try {
    json = await res.json();
  } catch {
    // 部分上游 /models 返回非 JSON；2xx 已说明鉴权通过
    return { ok: true, models: 0 };
  }
  return { ok: true, models: extractModelIds(json).length };
}
