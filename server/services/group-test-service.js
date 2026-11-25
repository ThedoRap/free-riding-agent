import { readAccounts, keyringKey } from "../../accounts/store.js";
import { callChatUpstream } from "../../gateway/upstream.js";
import { readConfig } from "../../config/settings-store.js";
import { readCustomChannels } from "../../store/custom-channels-store.js";
import { resolveRelay } from "../../relays/registry.js";
import { resolveModel } from "../../models/catalog.js";

/**
 * 分组连通性测试：对每个成员渠道发一次最小请求（max_tokens=1），
 * 只判断上游是否可达、鉴权是否通过，不读取正文。
 * 测试使用分组成员顺序，与真实调度的首选顺序一致。
 *
 * 成员分两类：
 *   - 内置渠道：按 provider 找账号，交给 callChatUpstream 走完整调度
 *   - 自定义渠道（provider 为 ch-…）：没有账号，凭据在渠道配置里，
 *     直接按渠道字段构造请求，与 upstream.js 的分组路径保持同一判定口径
 */

const MEMBER_TIMEOUT_MS = 45_000;

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("测试超时")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/** 自定义渠道成员的连通性测试：直接用渠道自身的 baseUrl/协议/密钥发一条最小请求。 */
async function testCustomMember(member, index, channel, startedAt) {
  const base = {
    order: index,
    provider: member.provider,
    model: member.model,
    weight: member.weight ?? 1,
    label: channel.name,
    accountId: null,
  };
  if (channel.enabled === false) {
    return { ...base, ok: false, status: "disabled", latencyMs: 0, error: "该自定义渠道已停用" };
  }
  if (!channel.models.includes(member.model)) {
    return { ...base, ok: false, status: "model_missing", latencyMs: 0, error: `该渠道没有模型 ${member.model}` };
  }

  const isAnthropic = channel.protocol === "anthropic";
  const baseUrl = channel.baseUrl.replace(/\/+$/, "");
  const url = /\/chat\/completions$|\/messages$/.test(baseUrl)
    ? baseUrl
    : `${baseUrl}${isAnthropic ? "/messages" : "/chat/completions"}`;

  const body = { model: member.model, max_tokens: 1, stream: false, messages: [{ role: "user", content: "ping" }] };

  // 与真实调度一致：多把密钥按序尝试，鉴权/限流/额度/5xx 换下一把
  const keyEntries = Array.isArray(channel.apiKeys) && channel.apiKeys.length > 0
    ? channel.apiKeys
    : channel.apiKey ? [{ apiKey: channel.apiKey, label: "" }] : [];
  const attempts = keyEntries.length > 0 ? keyEntries : [{ apiKey: null, label: "" }];

  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const entry = attempts[i];
    const headers = { "Content-Type": "application/json", Accept: "text/event-stream" };
    if (isAnthropic) headers["anthropic-version"] = "2023-06-01";
    if (entry.apiKey) {
      if (channel.auth === "x-api-key") headers["x-api-key"] = entry.apiKey;
      else headers.Authorization = `Bearer ${entry.apiKey}`;
    }

    try {
      const res = await withTimeout(
        directFetchForTest(url, { method: "POST", headers, body: JSON.stringify(body) }),
        MEMBER_TIMEOUT_MS
      );
      const ok = res.status >= 200 && res.status < 300;
      const retryable = res.status === 401 || res.status === 403 || res.status === 429 || res.status === 402 || res.status >= 500;

      if (ok) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return {
          ...base,
          ok: true,
          status: res.status,
          latencyMs: Date.now() - startedAt,
          error: "",
          // 多密钥时告诉用户是哪一把生效
          label: attempts.length > 1
            ? `${channel.name}（密钥 ${i + 1}/${attempts.length}${entry.label ? `：${entry.label}` : ""}）`
            : channel.name,
        };
      }

      let detail = "";
      const text = await res.text().catch(() => "");
      try {
        const json = JSON.parse(text);
        detail = json?.error?.message || json?.message || "";
      } catch {
        detail = text.slice(0, 120);
      }
      lastErr = {
        ...base,
        ok: false,
        status: res.status,
        latencyMs: Date.now() - startedAt,
        error: `HTTP ${res.status}${detail ? ` ${detail}` : ""}${attempts.length > 1 ? `（密钥 ${i + 1}/${attempts.length}）` : ""}`,
      };
      if (!retryable) return lastErr;
    } catch (err) {
      lastErr = {
        ...base,
        ok: false,
        status: "error",
        latencyMs: Date.now() - startedAt,
        error: err.message || String(err),
      };
    }
  }
  return lastErr || { ...base, ok: false, status: "error", latencyMs: Date.now() - startedAt, error: "测试失败" };
}

/** 出站请求统一走 direct-fetch（内置 safe-fetch 守卫）。 */
async function directFetchForTest(url, init) {
  const { directFetch } = await import("../../net/direct-fetch.js");
  return directFetch(url, { ...init, signal: AbortSignal.timeout(MEMBER_TIMEOUT_MS) });
}

async function testMember(member, index, group, accounts, relay, customChannels) {
  const startedAt = Date.now();
  const base = {
    order: index,
    provider: member.provider,
    model: member.model,
    weight: member.weight ?? 1,
  };

  // 自定义渠道优先：provider 是渠道 id（ch-…）时没有账号，走专用测试
  const channel = customChannels.find((c) => c.id === member.provider);
  if (channel) return testCustomMember(member, index, channel, startedAt);

  const providerAccounts = accounts.filter((account) => account.provider === member.provider);
  if (providerAccounts.length === 0) {
    return {
      ...base,
      ok: false,
      status: "no_account",
      latencyMs: 0,
      error: "该渠道没有账号",
    };
  }
  /**
   * ── 成员模型不在目录里时，必须走**分组路径**（2026-11-25 修）
   *
   * 直连路径用 resolveModel(`${provider}/${model}`) 查**当前生效的目录**（静态目录
   * + 面板「获取模型」后的动态替换：model-refresh-service 拉上游列表后由
   * models/catalog.js::applyDynamicProviderModels **整表替换**该渠道的内置模型表）。
   * 所以「内置表里能解析」不代表线上能解析 —— 上游列表里没有的 id 刷新后就查不到。
   * 真实分组请求根本不查目录（callGroupUpstream 直接用 member.provider + member.model）。
   * 于是「模型 id 不在（生效）目录、但上游实际可用」的成员（线上实测 LongCat-2.0 /
   * hy3）点连通性测试会误报「模型不存在或同名模型分布在多个渠道」，
   * 而用分组名发真实请求是通的 —— 测试与真实链路用两套判据，结论必然分叉。
   *
   * 修法：目录解析不了就给一个临时分组对象（id 固定，避免和真实分组混淆），
   * 走与真实分组完全相同的候选与出站路径；能解析的成员保持直连路径不变。
   */
  const modelInCatalog = Boolean(resolveModel(`${member.provider}/${member.model}`));
  const bodyBuffer = Buffer.from(
    JSON.stringify({
      model: member.model,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      stream: false,
    })
  );
  const groupOverride = modelInCatalog
    ? undefined
    : {
        id: "__connectivity_test__",
        name: member.model,
        members: [{ provider: member.provider, model: member.model, weight: member.weight ?? 1 }],
        strategy: group?.strategy || "sticky",
        expiryPriority: group?.expiryPriority !== false,
      };
  try {
    const result = await withTimeout(
      callChatUpstream({
        bodyBuffer,
        inboundModel: modelInCatalog ? `${member.provider}/${member.model}` : member.model,
        groupOverride,
        accounts: providerAccounts,
        keyringKey,
        relay,
        groupOnly: false,
      }),
      MEMBER_TIMEOUT_MS
    );
    const status = result.upstreamResponse.status;
    const ok = status >= 200 && status < 300;
    try {
      await result.upstreamResponse.body?.cancel();
    } catch {
      // 只测试连通性，不读取响应正文
    }
    return {
      ...base,
      ok,
      status,
      latencyMs: Date.now() - startedAt,
      accountId: result.account?.id || null,
      label: result.account?.label || "",
      error: ok ? "" : `HTTP ${status}`,
    };
  } catch (err) {
    return {
      ...base,
      ok: false,
      status: "error",
      latencyMs: Date.now() - startedAt,
      error: err.message || String(err),
    };
  }
}

export async function testGroupMembers(group) {
  const [accounts, config, customChannels] = await Promise.all([
    readAccounts(),
    readConfig(),
    // 需要明文密钥才能发测试请求；只在服务端使用，不返回给前端
    readCustomChannels({ withSecrets: true }).catch(() => []),
  ]);
  const resolution = await resolveRelay({ config });
  const relay = resolution.mode === "relay" ? resolution.relay : null;
  // 分批并发，避免一次对很多渠道同时发起测试请求。
  const results = [];
  for (let start = 0; start < group.members.length; start += 4) {
    const chunk = group.members
      .slice(start, start + 4)
      .map((member, offset) => testMember(member, start + offset, group, accounts, relay, customChannels));
    results.push(...(await Promise.all(chunk)));
  }
  return {
    groupId: group.id,
    name: group.name,
    strategy: group.strategy,
    testedAt: new Date().toISOString(),
    results,
  };
}
