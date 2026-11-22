/**
 * kilo-free —— Kilo AI 公共网关的免密钥免费池。
 *
 * ── 与其它渠道的根本区别：**没有账号、没有 Key、没有登录**
 *   上游 `https://ai-gateway.kilo.ai/api/v1` 对免费模型完全不校验凭据
 *   （2026-11-22 实测：不带 Authorization / 不带任何提权头，POST 直接 200）。
 *   所以本渠道不需要 OAuth 流程、不需要 refresh、也不该发 Authorization ——
 *   多发一个假 Bearer 反而是破绽。
 *
 * ── 账号模型：一条「占位账号」
 *   网关的调度层是按账号轮转的（冷却 / 粘性 / 失败换号都挂在账号上），
 *   完全没有账号会让整条链路走不通。所以这里用**一条固定占位账号**：
 *   id 固定、token 固定为空串、meta 里打 keyless 标记。
 *   凭据为空 → headersFor 必须跳过 Authorization（见 kilo 分支）。
 *
 * ── 免费池判据：listing 的 `isFree: true`
 *   网关共 470 个模型，其中 13 个 `isFree: true`（2026-11-22 实测）。
 *   其余是付费 id，无 Key 请求会 401/402 —— 不要把付费 id 放进我们的目录，
 *   否则用户点开就是报错。
 *
 * ── 已知代价（必须让用户看见）
 *   Kilo 官方在模型卡上声明：免费池的 prompt 可能被记录用于改进服务。
 *   这条要写进面板提示，不能只写在代码注释里。
 */
export const kiloFree = {
  id: "kilo-free",
  label: "Kilo Free",
  family: "kilo",
  channel: "free",
  host: "ai-gateway.kilo.ai",
  // ★ 关键：这条渠道不需要凭据。
  //
  // ⚠️ 防线是**单点**，别误以为是双保险（2026-11-22 审查纠正）：
  //   真正挡住 `Authorization` 的是占位账号的**空字符串 token** ——
  //   `headersFor` 开头有 `if (!provider || !token) return headers;`，
  //   空 token 直接返回纯 provider.headers。
  //   `auth: "none"` **不是**一个 headersFor 会识别的值：headersFor 里没有
  //   `auth === "none"` 分支，token 一旦非空，它会落进兜底的
  //   `else { headers.Authorization = "Bearer " + token }`。
  //   所以：token 必须保持空串，`ensureKeylessAccounts` 负责把它纠正回来，
  //   护栏 `pure:keyless` 有 4 条断言盯着这件事。
  //   这里写 `auth: "none"` 只是**声明性标记**（说明「本渠道无鉴权」），
  //   不提供任何运行时防护。
  auth: "none",
  // 占位账号：网关调度层需要一个 account 对象，但本渠道没有真实账号。
  // 用固定 id 保证「多账号轮转」不会误开（同一条目重复即同一账号）。
  keyless: true,
  placeholderAccount: {
    id: "kilo-free-keyless",
    label: "Kilo 免费池（免密钥）",
    provider: "kilo-free",
    token: "",
    meta: { keyless: true },
  },
  chat: {
    baseUrl: "https://ai-gateway.kilo.ai/api/v1/chat/completions",
    forceStream: false,
    format: "openai",
  },
  // 上游模型清单端点：`GET {base}/models`，取 `data[].isFree === true`。
  modelsUrl: "https://ai-gateway.kilo.ai/api/v1/models",
  /**
   * Kilo 自己的客户端会带这两个归属头（官方文档写明可选）。
   * 刻意带真值而不是伪装成编辑器：网关按 referrer 统计时看到的是「这个项目」，
   * 不是伪造身份 —— 与「请求头保真优先」的原则一致（不发假值）。
   */
  headers: {
    "http-referer": "https://kilo.ai/",
    "x-title": "free-riding-agent",
  },
  /**
   * 免费池 prompt 可能被上游记录。这条会被面板读取并在渠道卡片上显示，
   * 不是纯注释 —— 用户必须能在启用前看到。
   */
  privacyNotice: "Kilo 免费池由上游公共网关提供，prompt 可能被记录用于改进其服务。请勿发送敏感内容。",
};
