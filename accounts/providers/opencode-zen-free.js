/**
 * opencode-zen-free —— OpenCode Zen 的**匿名免费车道**（`/inference/*`）。
 *
 * ── 与我们已有的 opencode-zen / opencode-go 的区别（这三条是不同端点）
 *   | 渠道                 | 端点                        | 凭据       |
 *   | opencode-zen（已有） | `/zen/v1/chat/completions`   | 必需 API Key |
 *   | opencode-go（已有）  | `/zen/go/v1/chat/completions`| 必需 API Key |
 *   | **opencode-zen-free**| `/inference/openai/v1/...`   | **不需要** |
 *
 *   实测（2026-11-22）：无 Key 打 `/zen/v1` 返回 401；打 `/inference/v1` 有正常响应，
 *   但当前返回 `FreeUsageLimitError`「Free usage limit reached」——**额度是按出口 IP 计的**，
 *   一个出口烧完要换出口或等窗口刷新。
 *
 * ── 为什么仍然接入（上游限流时也接）
 *   ① 额度是**按 IP 的窗口制**，不是永久封禁；换出口/等窗口即可恢复，
 *      接入方需要的是「能用的时候立刻能用」，而不是等我们确认可用才写代码；
 *   ② 复用 opencode-zen 的模型目录里带 `-free` 后缀的 11 个模型，
 *      模型 id 与端点严格对应（`deepseek-v4.1-flash-free` 等）；
 *   ③ 上游明确拒绝时按 429 处理（不是 403、不是 401），网关的冷却逻辑会
 *      自动把这条渠道放到一边，不影响其它渠道 —— 这正是账号池的价值。
 *
 * ── 与 kilo-free 一样是免密钥渠道
 *   没有账号、没有 Key，用固定占位账号；凭据为空时不发 Authorization。
 */
export const opencodeZenFree = {
  id: "opencode-zen-free",
  label: "OpenCode Zen 免费",
  /**
   * ★ family 必须是 "opencode-zen-free"，不是 "opencode"（2026-11-22 第二轮审查 P1-7）。
   *
   * 这个字段是**账号侧**的家族归属，会被 `/api/accounts` 原样带出，
   * 账号页与额度页按它分组。它必须与另外两处一致：
   *   · models/catalog.js 的 FAMILIES（模型页分区）
   *   · web/js/data/channels.js 的 family（前端渠道墙）
   *
   * 第一版写成 "opencode" 时实测的后果：
   *   `/api/accounts` 里这个账号的 family 是 "opencode" → 账号页把它归进
   *   「OpenCode」家族，而模型页里它是独立的「OpenCode Zen 免费」分区 ——
   *   同一个渠道在两张页面上属于不同家族，用户会以为是两个东西。
   *   另外 accounts-service 的 opencodePlan 校验也对它放行（它根本不是那三档套餐）。
   *
   * 为什么不沿用 "opencode"：与 catalog 里独立成家族的原因相同 ——
   * 它与付费 opencode 家族有 2 个同名模型 id，且额度池完全不同（免费按 IP 计）。
   */
  family: "opencode-zen-free",
  channel: "zen-free",
  host: "opencode.ai",
  // 免凭据（同 kilo-free）：headersFor 据此跳过 Authorization
  auth: "none",
  keyless: true,
  placeholderAccount: {
    id: "opencode-zen-free-keyless",
    label: "OpenCode Zen 免费车道（免密钥）",
    provider: "opencode-zen-free",
    token: "",
    meta: { keyless: true },
  },
  chat: {
    // ★ 免费车道的正确端点：/inference/openai/v1，不是 /zen/v1
    baseUrl: "https://opencode.ai/inference/openai/v1/chat/completions",
    // 清单里 union-alpha 走 Anthropic 形 /messages（参考实现这么分的），
    // 但我们只接 OpenAI 形的 -free 子集，故不设 anthropicBaseUrl。
    forceStream: false,
    format: "openai",
  },
  modelsUrl: "https://opencode.ai/inference/v1/models",
  /**
   * 客户端身份头：上游按此判定「是不是官方客户端」。
   * 与已有 opencode-zen 保持同一套值（同一家的网关，指纹应当一致）。
   */
  headers: {
    Accept: "text/event-stream",
    "User-Agent": "opencode/1.18.35",
    "x-opencode-client": "cli",
  },
  /**
   * 额度语义：按出口 IP 的窗口制。面板上要显示成「限流中请换出口」而不是
   * 「账号失效」——这两者的处置完全不同（前者换个代理就好，后者要重新登录）。
   */
  quotaNotice: "免费额度按出口 IP 计算，429 表示该出口的窗口已满：换中继/代理或等待窗口刷新即可恢复。",
};
