/**
 * lobsterai —— LobsterAI（有道龙虾）渠道常量。
 *
 * ── 协议来源与实测（2026-11-22）
 *   · 参考实现：`dsh-our-free-model/vendor/channel-pack/src/lobsterai*.ts`
 *     （上游 MIT，源自 `lobsterai2api` 的 Go 实现）
 *   · 我方实测：`GET https://lobsterai-server.youdao.com/api/models/available`
 *     不带 Bearer → **401**（证明端点活着且要求鉴权，不是 404 死链）
 *   · portal `https://lobsterai.youdao.com/portal` → **200**
 *   · 版本接口返回 `date: "2026-11-20"`（比参考实现记录的 2026.9.4 新）
 *
 * ── 五个端点（这是全部，别自己加）
 *   | 用途       | 方法 | 路径                            | 认证    |
 *   | 换 token   | POST | /api/auth/exchange              | 无      |
 *   | 续期       | POST | /api/auth/refresh               | 无      |
 *   | 对话       | POST | /api/proxy/v1/chat/completions  | Bearer  |
 *   | 模型列表   | GET  | /api/models/available           | Bearer  |
 *   | 积分余额   | GET  | /api/user/profile-summary       | Bearer  |
 *
 * ── 统一信封 `{code, msg, data}`，`code !== 0` 即失败
 *   **唯一例外是 chat 端点**：它返回裸 SSE，不套信封。这条不搞混是移植的第一关
 *   （参考实现在这里专门写了注释强调）。
 *
 * ── 续期的陷阱（参考实现标注为「最容易漏掉的地方」）
 *   refresh 请求体**不是只带 refreshToken**，还要带
 *   `firstKeyfrom` / `latestKeyfrom` / `uuid`。这三个字段在登录时由**客户端**生成、
 *   必须在之后每次续期时原样回传。丢了 → 续期失败 → 用户只能重新登录。
 *   所以它们必须随凭据一起持久化（我们放在 account.meta）。
 */
export const lobsterai = {
  id: "lobsterai",
  label: "LobsterAI（有道）",
  family: "lobsterai",
  channel: "lobsterai",
  host: "lobsterai-server.youdao.com",
  auth: "bearer",
  chat: {
    baseUrl: "https://lobsterai-server.youdao.com/api/proxy/v1/chat/completions",
    // chat 端点**只支持 SSE**，必须强制流式（上游对 stream:false 的行为未验证，
    // 参考实现也只走流式）。
    forceStream: true,
    format: "openai",
  },
  // ── 端点（集中定义，避免多处散写漂移）
  endpoints: {
    exchange: "/api/auth/exchange",
    refresh: "/api/auth/refresh",
    models: "/api/models/available",
    chat: "/api/proxy/v1/chat/completions",
    profile: "/api/user/profile-summary",
    // ★ 签到三步链（2026-11-22 补，见 gateway/lobsterai.js::claimLobsteraiCheckin）
    activitySlot: "/api/client-activities/slot",
    activityContext: "/api/client-activities",
  },
  /**
   * 签到槽位查询的三个固定 query 参数。
   *
   * **照抄官方客户端观测值**（参考实现 sigin.py:52-53 记录）：
   *   · placement=desktop_sidebar —— 声明「桌面端侧边栏」这个投放位
   *   · containerApiVersion=2 —— 容器协议版本
   *   · platform=win32 —— **伪装客户端形态**，即使服务跑在 macOS/Linux 也照发
   *     win32。它与运行环境无关，改了可能拿不到活动（宁可照抄）。
   */
  slotPlacement: "desktop_sidebar",
  slotContainerApiVersion: "2",
  slotPlatform: "win32",
  apiBase: "https://lobsterai-server.youdao.com",
  portalBase: "https://lobsterai.youdao.com",
  callbackPath: "/auth/callback",
  // ── 客户端身份
  //
  // ★ 2026-11-29 纠正：此前沿用了 Go 参考实现里的 `LobsterAI/0.1.0`，
  //   但实证显示该固定 UA 与时间戳 keyfrom 会触发服务端 40302 TEMP_RESTRICTED
  //   （「勿通过第三方反向代理或插件转接」）。官方客户端及 opencode-lobster-auth
  //   实测均使用 `LobsterAI/<动态版本号>`。默认回退为已知版本号，运行时由
  //   `gateway/lobsterai.js` 按实时 clientVersion 动态拼出 `LobsterAI/<version>`。
  userAgent: "LobsterAI/2026.11.20",
  /**
   * `X-LobsterAI-Client-Capabilities` 必须声明这两项，各自解决一个具体问题
   * （参考实现 2026-09-17 用真实凭据实测）：
   *   · `kimi-k3-agentic-v1` —— **模型列表的准入条件**。不带 → 只回 25 个模型
   *     且没有 kimi-k3；带上 → 26 个。
   *   · `thinking-level-control-v1` —— **关闭思考的前提**。不带时
   *     `reasoning_effort: "off"` 直接 500。
   */
  clientCapabilities: "kimi-k3-agentic-v1,thinking-level-control-v1",
  /** 客户端版本号查询端点（第三方域名，响应**不是**统一信封）。 */
  clientVersionApi: "https://api-overmind.youdao.com/openapi/get/luna/hardware/lobsterai/prod/update",
  /** 动态拉取失败时的兜底版本号（2026-11-22 实测的最后一个已知值）。 */
  fallbackClientVersion: "2026.11.20",
  /** 控制面请求超时（对话流式不适用）。 */
  requestTimeoutMs: 30_000,
  headers: {},
};
