/**
 * 免密钥渠道的占位账号自举。
 *
 * ── 为什么需要这一层
 *   本网关的调度完全建立在「账号」之上：模型页只列有可用账号的渠道、
 *   请求按账号轮转、冷却与粘性都挂在 account.id 上。免密钥渠道（Kilo 免费池、
 *   OpenCode Zen 匿名车道）**没有真实账号**，但如果不落一条账号记录，
 *   整条链路从模型可见性到选号都会走不通。
 *
 *   所以给它一条**占位账号**：固定 id、空凭据、`meta.keyless = true`。
 *   它不参与真实登录/续期（没有 token 可刷），也没有到期时间。
 *
 * ── 三条硬约束
 *   ① **幂等**：重复调用不产生第二条（按固定 id 去重）；
 *   ② **不碰真实账号**：只增/改自己那一条，绝不改写用户已登录的账号；
 *   ③ **失败不阻断启动**：自举失败只记日志，不能把整个网关拖挂
 *      （免费渠道是额外能力，不是启动前提）。
 */

import { readAccounts, writeAccounts } from "./store.js";
import { PROVIDERS } from "./providers.js";

/** 每个免密钥渠道的占位账号 id（固定，用于幂等去重）。 */
export const KEYLESS_ACCOUNT_IDS = {
  "kilo-free": "kilo-free-keyless",
  "opencode-zen-free": "opencode-zen-free-keyless",
};

/**
 * 该渠道是否是「免密钥」渠道（无账号、无 Key、无登录）。
 * 判据取自渠道常量的 `keyless` 标记 —— 单一事实来源，不在各处散写 id 列表。
 */
export function isKeylessProvider(providerId) {
  const provider = PROVIDERS[String(providerId || "")];
  return provider?.keyless === true;
}

/** 全部免密钥渠道 id。 */
export function keylessProviderIds() {
  return Object.values(PROVIDERS)
    .filter((provider) => provider?.keyless === true)
    .map((provider) => provider.id);
}

/**
 * 构造一条免密钥渠道的占位账号（**纯函数**，导出供护栏做行为断言）。
 *
 * 单独抽出来是因为「空凭据」这条约束**必须**可测：如果这里漏成非空 token，
 * headersFor 就不再走 `!token` 短路，会向 Kilo / OpenCode 发出
 * `Authorization: Bearer <假值>` —— 把「没有凭据」伪装成「凭据为空」，
 * 属于协议层撒谎（上游虽不一定拒，但这是错的）。
 *
 * @param {string} providerId 渠道 id
 * @returns {object|null} 渠道不存在时返回 null
 */
export function buildKeylessAccount(providerId) {
  const provider = PROVIDERS[String(providerId || "")];
  if (!provider || provider.keyless !== true) return null;
  return {
    id: KEYLESS_ACCOUNT_IDS[providerId] || `${providerId}-keyless`,
    provider: providerId,
    // ★ 空凭据是关键：headersFor 的 `!token` 短路据此跳过 Authorization。
    //   护栏 pure:keyless 有一条断言直接读这个字段，改坏会立刻变红。
    token: "",
    label: provider.placeholderAccount?.label || `${provider.label}（免密钥）`,
    enabled: true,
    status: "active",
    meta: { keyless: true },
    createdAt: new Date().toISOString(),
  };
}

/**
 * 确保每个免密钥渠道都有一条占位账号。
 *
 * 只做三件事：缺则补、在则确认字段没漂、真实账号一律不动。
 *
 * @returns {Promise<{added: string[], kept: string[], errors: string[]}>}
 */
export async function ensureKeylessAccounts() {
  const added = [];
  const kept = [];
  const errors = [];

  let accounts;
  try {
    accounts = await readAccounts();
  } catch (err) {
    // 账号库损坏时不要在这里「修」：那是 store 层的职责，这里只报告
    errors.push(`读取账号库失败：${err?.message || err}`);
    return { added, kept, errors };
  }

  let changed = false;
  for (const providerId of keylessProviderIds()) {
    const provider = PROVIDERS[providerId];
    const wantedId = KEYLESS_ACCOUNT_IDS[providerId] || `${providerId}-keyless`;
    const existing = accounts.find((account) => account && account.id === wantedId);

    if (existing) {
      // 已有：只纠正「渠道标记漂了」与「凭据被误填」两类问题 ——
      //   · provider 被改名（迁移遗留）→ 纠正；
      //   · token 非空（非空会让请求带上 `Authorization: Bearer <假值>`，
      //     把「没有凭据」伪装成「凭据为空」）→ 清空；
      //   · meta.keyless 丢了（影响前端识别免密钥卡）→ 补回。
      //
      // ★ 明确**不碰** enabled / note / label：
      //   enabled=false 是用户的主动决定（他可能就是要关掉这个免费渠道），
      //   自举没有资格替他打开。审查曾指出注释写了「纠正 enabled 被误关」
      //   但代码没做 —— 那是注释虚报能力，已按实际行为改写注释，
      //   而不是去补一段覆盖用户意图的代码。
      let touched = false;
      if (existing.provider !== providerId) {
        existing.provider = providerId;
        touched = true;
      }
      if (existing.token !== "") {
        existing.token = "";
        touched = true;
      }
      if (existing.meta?.keyless !== true) {
        existing.meta = { ...(existing.meta || {}), keyless: true };
        touched = true;
      }
      if (touched) changed = true;
      kept.push(providerId);
      continue;
    }

    accounts.push(buildKeylessAccount(providerId));
    added.push(providerId);
    changed = true;
  }

  if (changed) {
    try {
      await writeAccounts(accounts);
    } catch (err) {
      errors.push(`写回账号库失败：${err?.message || err}`);
    }
  }
  return { added, kept, errors };
}
