/**
 * amazonquick —— Amazon Quick（AWS AIDP 的 Quick Work 桌面协议）渠道常量。
 *
 * ── 协议形态
 *   不是 chat 端点：一次对话 = 一条 WebSocket 会话 + 一条 thread 的回合
 *   （AWS EventStream 二进制帧 + rawInputEvent/rawOutputEvent 信封）。
 *   实现见 gateway/amazonquick.js（会话/回合）、gateway/amazonquick-eventstream.js
 *   （编解码）、gateway/amazonquick-chat.js（OpenAI 适配）。
 *
 * ── tenant_url 是账号级的
 *   每个账号一个 tenant host（形如 `<cell>.dp.appintegrations.<region>.prod.plato.ai.aws.dev`），
 *   所以渠道常量里没有可用的固定 host —— `host` 留空，端点在账号 meta.tenantUrl。
 *
 * ── chat.format 用专用值 "amazonquick"
 *   gateway/upstream.js 的分派按这个 id 走 callAmazonQuickChat 专用通道；
 *   chat: null 的那批（capy / codearts / antigravity …）走的是另一个判据，
 *   本渠道需要 chat 对象承载 format 与 forceStream，故与 capy 同构。
 *
 * ── 凭据存放（2026-11-24 第 2 批定死）
 *   ① access token：本仓标准令牌位 `account.oauth.accessToken`（AES-256-GCM 加密落盘），
 *      与 capy / museweb / lobsterai 一致 —— upstream.js 通过
 *      `pick → withCredentials()` 把它解出来传给 callSpecialProvider。
 *   ② refresh token：`account.oauth.refreshToken`（本仓标准位：账号维护任务按它
 *      挑选要续期的账号，且与 accessToken 同一套加密）。**不放 meta**。
 *   ③ client_id：`meta.clientId`（公开标识，可明文）。
 *   ④ client_secret：`meta.clientSecretSealed` —— 用本机 keyring 的
 *      `encryptField` 加密后的串（与 loomy 的 `meta.encPassword` 同一套手段）。
 *      它是**每账号动态注册**得到的长期主凭证（拿到它就能无限次换 token），
 *      与 refresh token 同级，绝不能明文落盘。
 *      登录 / 导入两条写入路径都经 gateway/amazonquick-login.js::metaForStorage()
 *      （明文一律转密封）；读取走 openClientSecret()（密封优先，兼容早期明文导入）。
 *   ⑤ 其余身份与区域字段：`meta.tenantUrl / issuerUrl / region /
 *      clientSecretExpiresAt / refreshTokenExpiry / surfaceType /
 *      awsAccountId / externalId / email / displayName`。
 *   ⑥ 额度快照：`meta.quickUsage`（profile/usage 的解析结果）与
 *      `meta.quotaExpiry`（与其它窗口型渠道同口径，见 quota-service）。
 *
 *   为什么拆成独立字段而不是 meta.codeartsCredential 那种「整块凭据对象」：
 *     CodeArts 的整块对象是因为 AK/SK/STS + PKCE + DPoP 私钥必须原子更新；
 *     Amazon Quick 的 OAuth 材料彼此独立（clientId / clientSecret /
 *     refreshToken / 过期时刻），没有「必须一起换」的原子集。
 */
export const amazonquick = {
  id: "amazonquick",
  label: "Amazon Quick",
  family: "amazonquick",
  channel: "amazonquick",
  // 每账号自己的 tenant host：常量里没有可写的值（见文件头）
  host: "",
  auth: "bearer",
  chat: {
    // 本渠道没有固定 chat 端点：WS 目标由适配器按账号 meta.tenantUrl 现拼
    // （gateway/amazonquick.js::quickWsTarget + QUICK_WS_PATH）。
    // 这里留空是如实的：upstream.js 算出 chatUrl 后，amazonquick 的专用通道分支
    // 在 callSpecialProvider 里直接 return，chatUrl 不会被消费 —— 以前那个
    // `wss://{tenantHost}/...` 占位串运行时没有任何读取方。
    baseUrl: "",
    // 非流式由适配器内部聚合（上游本身就是增量事件流）
    forceStream: true,
    format: "amazonquick",
  },
  headers: {},
  // 账号 meta 的字段席位（2026-11-24 定死的形状；登录/续期/额度按此读写）。
  // clientSecret 明文**不**在席位里：落盘形态是加密后的 clientSecretSealed。
  //
  // ★ 这是**文档性声明**：全仓目前没有任何运行时消费方读取 metaFields
  //   （与 museweb 同款）。它的价值只是把「这个渠道会往 meta 写哪些字段」写在一处，
  //   改读写路径时能对照。列表按实际落盘形状维护：
  //   登录写入（amazonquick-login-service.js::completeQuickOAuth） +
  //   探测回写（quickUsage / quotaExpiry，见同一文件的 probeUsage） +
  //   导入映射（gateway/amazonquick-login.js::parseQuickAccountsJson）。
  //   cooldownUntil 是网关通用的运行时冷却字段，不属于本渠道的身份席位。
  metaFields: [
    "tenantUrl",
    "issuerUrl",
    "region",
    "clientId",
    "clientSecretSealed",
    "clientSecretExpiresAt",
    "refreshTokenExpiry",
    "surfaceType",
    "awsAccountId",
    "externalId",
    "email",
    "displayName",
    "quickUsage",
    "quotaExpiry",
  ],
};
