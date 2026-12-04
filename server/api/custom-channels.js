import {
  readCustomChannels,
  createCustomChannel,
  updateCustomChannel,
  removeCustomChannel,
  customChannelForApi,
  CHANNEL_KINDS,
} from "../../store/custom-channels-store.js";
import { checkOutboundUrl } from "../../net/safe-fetch.js";
import { fetchRemoteModels, testCustomChannelKey } from "../../store/custom-channel-models.js";
import { readConfig } from "../../config/settings-store.js";
import { pruneGroupsWithoutAccounts } from "../../store/groups-store.js";
import { pruneApiKeyModels } from "../services/api-key-service.js";

/**
 * 取设置页配的全局默认中继 id。
 *
 * ── 为什么这两个 handler 必须显式读它（2026-11-04 审计 P1）──────────
 * 聊天路径（gateway/upstream.js:2043）在渠道没绑中继时会回落到「全局默认中继」，
 * 而拉模型 / 测 Key 原先只传渠道自己的 relayId、globalRelayId 恒为 null，
 * 空值时直接直连。于是同一个渠道出现语义分裂：
 *   · 聊天 → 经全局中继 → 通
 *   · 拉模型 / 测 Key → 直连 → 超时/失败
 * 而渠道表单上明确写着「留空则跟随设置页的全局默认中继」（accounts.js:1211），
 * 这句话对这两条路径是假的。用户会看到「测试 Key 失败但聊天能用」。
 */
async function defaultRelayId() {
  try {
    const config = await readConfig();
    return String(config?.defaultRelayId || "").trim() || null;
  } catch {
    return null;
  }
}

function validate(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || "").trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) return { error: "渠道名须匹配 [A-Za-z0-9._-]{1,64}" };
    out.name = name;
  }
  if (!partial || body.baseUrl !== undefined) {
    const baseUrl = String(body.baseUrl || "").trim();
    const check = checkOutboundUrl(baseUrl);
    if (!check.ok) return { error: check.reason || "baseUrl 不合法" };
    out.baseUrl = baseUrl.replace(/\/+$/, "");
  }
  if (body.protocol !== undefined || !partial) {
    out.protocol = body.protocol === "anthropic" ? "anthropic" : "openai";
  }
  // 渠道能力：chat（默认）/ image / search。非对话渠道的 protocol 无意义，
  // 但仍落盘一份 openai 值，便于前端表单回显。
  if (body.kind !== undefined || !partial) {
    const kind = String(body.kind || "chat");
    if (!CHANNEL_KINDS.includes(kind)) return { error: "kind 只能是 chat / image / search" };
    out.kind = kind;
  }
  // 端点路径覆盖：留空按 kind 的默认路径（/chat/completions、/images/generations、/search）
  if (body.endpoint !== undefined) {
    const endpoint = String(body.endpoint || "").trim();
    if (endpoint && /[\s"'<>]/.test(endpoint)) return { error: "endpoint 含非法字符" };
    // 只允许相对路径：绝对 URL 会绕过 baseUrl 的出站校验（SSRF 面）
    if (/^http/i.test(endpoint) || (endpoint && !endpoint.startsWith("/"))) {
      return { error: "endpoint 必须是相对路径，例如 /images/generations" };
    }
    out.endpoint = endpoint;
  }
  if (body.auth !== undefined || !partial) {
    const auth = String(body.auth || "bearer");
    if (!["bearer", "x-api-key", "custom"].includes(auth)) return { error: "auth 只能是 bearer / x-api-key / custom" };
    out.auth = auth;
  }
  if (body.authHeader !== undefined) {
    const authHeader = String(body.authHeader || "").trim();
    // HTTP 头名必须是 token 字符集：含空格 / 冒号会让 fetch 抛 TypeError，
    // 最后被吞成 502，用户完全看不出是头名写错了。
    if (authHeader && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(authHeader)) {
      return { error: "authHeader 必须是合法的 HTTP 头名（不能含空格或冒号）" };
    }
    out.authHeader = authHeader;
  }
  if ((out.auth || "bearer") === "custom" && !String(out.authHeader ?? body.authHeader ?? "").trim()) {
    return { error: "auth=custom 时必须填写鉴权头名（如 X-Subscription-Token）" };
  }
  if (body.apiKey !== undefined) out.apiKey = String(body.apiKey || "").trim() || null;
  // 多密钥：每项 { apiKey?, label?, keep?, apiKeyTail? }；keep 表示沿用已保存的那把
  if (body.apiKeys !== undefined) {
    if (!Array.isArray(body.apiKeys)) return { error: "apiKeys 必须是数组" };
    out.apiKeys = body.apiKeys
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => ({
        ...(typeof entry.apiKey === "string" ? { apiKey: entry.apiKey.trim() } : {}),
        ...(entry.label !== undefined ? { label: String(entry.label || "").slice(0, 64) } : {}),
        ...(entry.keep === true ? { keep: true } : {}),
        ...(entry.apiKeyTail !== undefined ? { apiKeyTail: String(entry.apiKeyTail || "") } : {}),
      }));
  }
  // 模型列表：对话渠道必须有（路由靠 model 命中）；生图 / 搜索渠道可留空，
  // 此时按「第一个启用的同类渠道」兜底。
  // 只在「本次请求明确声明 kind」时强制：局部更新（partial）不带 kind 时
  // 无法判断存量渠道类型，不能拿 chat 的规则去卡生图 / 搜索渠道。
  const declaredKind = out.kind;
  if (body.models !== undefined || (!partial && declaredKind === "chat")) {
    const models = Array.isArray(body.models) ? body.models : String(body.models || "").split(",");
    out.models = models.map((m) => String(m).trim()).filter(Boolean);
    if (declaredKind === "chat" && out.models.length === 0) return { error: "对话渠道至少填写一个模型 id" };
  }
  // 出网通道：空串 / null 都表示「不单独绑定，跟随全局默认中继」。
  // 不校验 relay 是否存在 —— 中继被删时该字段留空即可回落到直连，
  // 让用户在渠道页看到「中继已失效」比在这里 422 更直观。
  if (body.relayId !== undefined) {
    const relayId = String(body.relayId || "").trim();
    out.relayId = relayId || null;
  }
  /**
   * 渠道图标（2026-11-20）：base64 data URL。
   *
   * 这里只判「是不是字符串」这类粗形状，真正的白名单 + 大小上限在
   * store 的 normalizeIcon —— 让校验只有一处，不会出现「API 放行、store 拒绝」
   * 或反过来。store 抛 validation_failed 时由 handler 转 422。
   * undefined 表示「本次不改」，null / "" 表示清除（回落内置几何图形）。
   */
  if (body.icon !== undefined) {
    if (body.icon !== null && typeof body.icon !== "string") return { error: "icon 必须是字符串（data URL）或 null" };
    out.icon = body.icon;
  }
  return { value: out };
}

export async function listHandler() {
  const channels = await readCustomChannels({ withSecrets: true });
  return { ok: true, data: { channels: channels.map(customChannelForApi) } };
}

export async function createHandler(body) {
  const checked = validate(body || {});
  if (checked.error) return err(422, "validation_failed", checked.error);
  let channel;
  try {
    channel = await createCustomChannel(checked.value);
  } catch (e) {
    // store 侧的 icon 白名单 / 大小上限抛 validation_failed —— 转成 422 让用户看见原因，
    // 不能让它冒泡成 500「内部错误」（用户只会以为服务器坏了，不会想到是图太大）。
    if (e?.code === "validation_failed") return err(422, "validation_failed", e.message);
    throw e;
  }
  const saved = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === channel.id);
  return { status: 201, body: { ok: true, data: { channel: customChannelForApi(saved || channel) } } };
}

export async function updateHandler(params, body) {
  const checked = validate(body || {}, { partial: true });
  if (checked.error) return err(422, "validation_failed", checked.error);
  let channel;
  try {
    channel = await updateCustomChannel(params.id, checked.value);
  } catch (e) {
    if (e?.code === "validation_failed") return err(422, "validation_failed", e.message);
    throw e;
  }
  if (!channel) return err(404, "not_found", "自定义渠道不存在");
  const saved = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === params.id);
  return { ok: true, data: { channel: customChannelForApi(saved || channel) } };
}

export async function removeHandler(params) {
  const ok = await removeCustomChannel(params.id);
  if (!ok) return err(404, "not_found", "自定义渠道不存在");
  await pruneGroupsWithoutAccounts();
  await pruneApiKeyModels({ channelIds: [params.id] });
  return { status: 204, body: null };
}

/**
 * POST /api/custom-channels/models —— 拉取上游模型列表。
 *
 * 两种用法：
 *   1) { id }：用已保存渠道的 baseUrl/协议/密钥（编辑时用，前端拿不到明文 key）
 *   2) { baseUrl, protocol, auth, apiKey }：新增时还没保存，直接按表单参数探测
 * 两者都给时以 id 的存储配置为底、显式参数覆盖（支持"改了 URL 先试再保存"）。
 */
export async function modelsHandler(body) {
  const input = body || {};
  let stored = null;
  if (input.id) {
    stored = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === input.id);
    if (!stored) return err(404, "not_found", "自定义渠道不存在");
  }

  const params = {
    baseUrl: input.baseUrl !== undefined ? input.baseUrl : stored?.baseUrl,
    protocol: input.protocol !== undefined ? input.protocol : stored?.protocol,
    auth: input.auth !== undefined ? input.auth : stored?.auth,
    authHeader: input.authHeader !== undefined ? String(input.authHeader || "").trim() : (stored?.authHeader || ""),
    // 出网通道：表单显式传的优先，其次已保存渠道上绑定的中继。
    // 被墙的上游必须靠中继才拉得到目录，否则「填对地址也一直失败」。
    relayId: input.relayId !== undefined ? input.relayId : (stored?.relayId || null),
    // 渠道没绑时回落设置页的全局默认中继，与聊天路径同口径
    globalRelayId: await defaultRelayId(),
  };
  // 显式传了 apiKey 且非空则用新的；否则回落到已保存的第一把可用密钥
  const typedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  params.apiKey = typedKey || stored?.apiKeys?.[0]?.apiKey || stored?.apiKey || null;

  if (!params.baseUrl) return err(422, "validation_failed", "缺少 baseUrl");
  const check = checkOutboundUrl(String(params.baseUrl));
  if (!check.ok) return err(422, "validation_failed", check.reason || "baseUrl 不合法");

  const result = await fetchRemoteModels(params);
  // 拉取失败不算服务端错误：返回 200 + ok:false，前端据此提示手动填写
  return { ok: true, data: result };
}

function err(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}

/**
 * POST /api/custom-channels/test-key —— 测试单把 API Key 是否可用。
 *
 * 入参两种形态：
 *   1) { apiKey, baseUrl, protocol, auth }：新增时还没保存，直接用表单里的明文
 *   2) { id, apiKeyTail }：编辑已保存的 key（前端不持有明文），按尾号取回密钥
 * 多 key 渠道只测第一把无法定位是哪把失效，所以前端每行都有一个测试按钮。
 */
export async function testKeyHandler(body) {
  const input = body || {};
  let apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  let stored = null;

  if (input.id) {
    stored = (await readCustomChannels({ withSecrets: true })).find((c) => c.id === input.id);
    if (!stored) return err(404, "not_found", "自定义渠道不存在");
    // 生图 / 搜索渠道没有对话端点，用对话请求测 key 只会得到误导性的 401/404。
    // 直接说明该按钮只适用于对话渠道，验证请调用 /v1/images/* 或 /v1/search。
    if (stored.kind !== "chat") {
      return {
        ok: true,
        data: {
          ok: false,
          reason: stored.kind === "image"
            ? "生图渠道请用 POST /v1/images/generations 实测（测试按钮只适用于对话渠道）"
            : "搜索渠道请用 POST /v1/search 实测（测试按钮只适用于对话渠道）",
        },
      };
    }
    // 未指定尾号时测试第一把；指定了则精确定位那一把
    const tail = String(input.apiKeyTail || "");
    const hit = tail
      ? stored.apiKeys.find((k) => String(k.apiKeyTail) === tail)
      : stored.apiKeys[0];
    if (!hit?.apiKey) return err(422, "validation_failed", "找不到对应的密钥");
    if (!apiKey) apiKey = hit.apiKey;
  }

  if (!apiKey) return err(422, "validation_failed", "缺少 apiKey");

  const baseUrl = input.baseUrl !== undefined ? input.baseUrl : stored?.baseUrl;
  const check = checkOutboundUrl(String(baseUrl || ""));
  if (!check.ok) return err(422, "validation_failed", check.reason || "baseUrl 不合法");

  const result = await testCustomChannelKey({
    baseUrl,
    protocol: input.protocol !== undefined ? input.protocol : stored?.protocol,
    auth: input.auth !== undefined ? input.auth : stored?.auth,
    authHeader: input.authHeader !== undefined ? String(input.authHeader || "").trim() : (stored?.authHeader || ""),
    apiKey,
    // 与 modelsHandler 同口径：测试也要走聊天实际用的那条出网通道
    relayId: input.relayId !== undefined ? input.relayId : (stored?.relayId || null),
    globalRelayId: await defaultRelayId(),
  });
  // 测试失败是业务结果而非服务端错误：返回 200 + ok:false 让前端展示原因
  return { ok: true, data: result };
}
