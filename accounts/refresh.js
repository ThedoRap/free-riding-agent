import { directFetch, directFetchStrict } from "../net/direct-fetch.js";
import { getProvider } from "./providers.js";
import { keyringKey, migrateProviderId, openOAuth, readAccounts } from "./store.js";
import { logWarn } from "../gateway/logbuf.js";

/**
 * X-Refresh-Token 头式刷新（
 * **refresh 永远 directFetch**（硬约束 5）。失败返回 null 不抛异常（调用侧降级用旧 token）。
 * 并发去重：同 refreshToken 的 in-flight promise 共享。
 *
 * ── 2026-11-04：改用 directFetchStrict ────────────────────────────
 * 聊天/用量现在可以跑在 net/relay-scope.js 的作用域里（账号绑了中继的渠道
 * 走中继出网）。续期若继续用普通 directFetch，会命中该作用域并把
 * refresh_token 发到中继机器——那是长期主凭证（Google 只下发一次），泄露即
 * 等于账号被接管。因此续期一律 directFetchStrict，绕开所有作用域
 * （仅 REFRESH_VIA_RELAY_HOSTS 里国内直连不通的域例外）。
 */

const inFlight = new Map();

/**
 * 是否需要「重新登录」式续期（没有 refresh_token 的渠道）。
 *
 * Loomy 这类上游用手机号+密码换 14 天 session，根本不发 refresh_token，
 * 因此不能因为 refreshToken 为空就跳过——它的续期方式是拿保存的密码重登。
 */
export function usesReloginRenewal(providerId) {
  return providerId === "loomy" || providerId === "monkeycode" || providerId === "monkeycode-intl";
}

/**
 * 纯判定：该渠道 + 该 meta 是否具备重新登录续期的条件。
 *
 * · loomy：手机号 + 密码（loginid / phone + encPassword）
 * · monkeycode(-intl)：邮箱 + 密码（email + encPassword）
 *   它上游没有 refresh 接口（实测 8 个候选端点全 404），只能重登。
 *   微信扫码 / 短信登录的账号 has_password=false，拿不到密码，判 false。
 */
export function isReloginRenewableMeta(providerId, meta) {
  if (!usesReloginRenewal(providerId)) return false;
  if (providerId === "loomy") return Boolean(meta?.loginid && meta?.encPassword);
  // monkeycode 系：email 优先，兼容早期只存 loginid 的账号
  return Boolean((meta?.email || meta?.loginid) && meta?.encPassword);
}

/**
 * 本渠道是否具备「自动续期」能力（纯判定，不发请求）。
 *
 * ── 为什么必须有这个函数 ────────────────────────────────────
 * `doRefresh` 内部其实已经为十几个渠道写好了续期实现，但**请求路径的调用条件
 * 是 `provider.oauth`**（见 gateway/upstream.js）。而 `provider.oauth` 只在
 * providers.js 里给 codebuddy-cn / codebuddy-intl 两个渠道配过（它描述的是
 * 「这个渠道用哪套 OAuth 刷新端点」）。结果是：
 *
 *   minimax / trae / qoder / cline / autoclaw / accio / codearts /
 *   antigravity / orcaterm / xiaohuanxiong
 *   —— 这 14 个渠道明明有续期实现，请求路径却**永远不会调用**。
 *
 * 后果不是「续期慢」，而是「续期不发生」：accessToken 一旦过期，请求直接拿 401，
 * 而 401 的处置是 markAccountInvalid（把账号钉成 credential_invalid 并停用）。
 * 用户看到的现象就是「很多账号突然失效，只能删掉重登」。
 *
 * 实际受影响的渠道共 14 个（NATIVE_REFRESH_PROVIDERS 里的那些）。
 *
 * officeace 曾在名单外，但**不是**因为「没有可续的东西」—— 它登录时就拿到了
 * refreshToken + DPoP 私钥。2026-10-28 补齐了续期实现（gateway/officeace.js::
 * refreshOfficeAce）后已入列。教训成立：名单必须与 doRefresh 的分支严格一一对应
 * —— 加分支的同时必须加名字，反之亦然；只加一边会让 canAutoRefresh 撒谎
 * （要么白挨一次注定失败的刷新，要么明明能刷却永不调度）。
 *
 * 所以能力判定必须由**续期实现是否存在**决定，而不是由 `provider.oauth`
 * 这个无关字段决定。`provider.oauth` 只作为「该渠道用通用 OAuth 刷新」的一个来源。
 *
 * 注意：这里只判「有没有实现」，不判「现在该不该刷」。窗口与过期判定在
 * accounts/selection.js 的 needsRefresh 里，两者职责分开。
 */
const RELOGIN_PROVIDERS = new Set(["loomy", "monkeycode", "monkeycode-intl"]);

/** 有专属续期实现的渠道（与 doRefresh 的分支一一对应，改一处必须改两处）。 */
const NATIVE_REFRESH_PROVIDERS = new Set([
  "minimax",
  "xiaohuanxiong",
  // ★ 2026-11-22：LobsterAI 续期。注意它的 refresh 请求体必须带
  //   uuid/firstKeyfrom/latestKeyfrom（见 gateway/lobsterai.js），
  //   所以 doRefresh 分支要把 meta 传进去。
  "lobsterai",
  "cline-free",
  "cline-pass",
  "autoclaw-cn",
  "autoclaw-global",
  "trae",
  "trae-intl",
  "qoder-cn",
  "qoder-intl",
  "qwenwork",
  "accio",
  "accio-cn",
  "codearts",
  "antigravity",
  "orcaterm",
  // CPA 六渠道里可刷新的五个（devin 的 session token 长效且无 refresh 接口）
  "codex",
  "claude",
  "grok",
  "kimicode",
  "muse",
  // KimiWork（Kimi 桌面账号）：AuthService/RefreshToken（gateway/kimiwork.js）
  "kimiwork",
  // OfficeAce：控制面临时 AK/SK/STS 约 2 小时到期，用 refresh_token + 登录那把
  // DPoP 私钥换新的（gateway/officeace.js::refreshOfficeAce）。此前完全没有续期
  // 实现，2 小时后余额/签到静默 401，而面板读起来像「上游未提供余额接口」。
  "officeace",
  // MuseWeb：Cookie 长效，但 notary token 短期 + vmId 可能因 VM 重建而变，
  // 续期=重新跑 /api/session → /api/hatch/token（gateway/museweb.js）。
  "museweb",
  // ★ 2026-11-24：Amazon Quick（AWS sso-oidc）。access_token 默认 1 小时寿命，
  //   refresh_token + 每账号动态注册的 client_id/client_secret 换新
  //   （gateway/amazonquick-login.js::refreshOidcToken，端口自 store.go:947-1023）。
  //   clientSecret 从 meta.clientSecretSealed 解密，所以 doRefresh 分支必须拿 meta。
  "amazonquick",
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。**模型 key 不可刷新**（永不 expires，
  //   官方 refreshStepOAuth 只认常量占位串）；这里登记的是 meta.oasis 里的
  //   **账号会话**（Passport RefreshToken，access JWT ~30 分钟）。
  //   注意：oauth.accessToken 与它的到期时间在续期里原样不动 ——
  //   doRefresh 分支只返回 metaPatch，见下方 stepcode 分支。
  "stepcode-cn",
  "stepcode-intl",
]);

/**
 * 有续期接口、但凭据形态不支持「只靠 refresh_token」刷新的渠道。
 *
 * orcaterm：它的刷新请求体就是**旧的 accessToken 本身**（上游按 accessToken 换新
 * token，没有独立 refresh_token）。所以「能不能刷」取决于手里有没有 accessToken，
 * 而不是有没有 refreshToken。上游.js 的 hasCredential 判定需要知道这一点。
 */
export const TOKEN_ONLY_REFRESH_PROVIDERS = new Set(["orcaterm"]);

/**
 * 构造续期用的 meta —— **必须带上明文 accessToken**。
 *
 * ── 为什么不能只传 `account.meta` ─────────────────────────────
 * 有几个渠道的续期材料本身就在（解密后的）accessToken 字段里，而不是 meta：
 *   · orcaterm  —— 上游按**旧 accessToken** 换新 token（没有独立 refresh_token）
 *   · codearts  —— accessToken 是 `{v:1,credential}` 载荷，与 meta.codeartsCredential
 *                  互为副本；只读 meta 会在两份不一致时拿到**已被消费**的一次性
 *                  refresh token，上游回 STS5.1806（2026-10-27 线上实锤）
 * 调用方手里本来就有 `openOAuth()` 解出来的 accessToken，带上即可；其它渠道
 * 多这一个字段无副作用。
 *
 * 凡是要调 `refreshToken(...)` 的地方都用这个函数拼 meta，不要再手写
 * `account.meta || {}` —— 那正是上面两个渠道踩坑的写法。
 */
export function refreshMeta(account, accessToken) {
  return {
    ...(account?.meta || {}),
    accessToken: accessToken ?? "",
    relayId: account?.relayId || null,
    // 账号 id 让续期分支能按 id 回写 / 读最新凭据（MuseWeb 轮换 Cookie 时必须知道是哪条账号）。
    accountId: account?.id || "",
  };
}

export function canAutoRefresh(providerId, meta = null, provider = null) {
  if (!providerId) return false;
  // 历史 provider id（`kimi` → `kimicode`，2026-10-30 重命名）统一归一到现行 id，
  // 否则旧账号（落盘还没被 accounts/store.js 读取时迁移过的）会被判成「不可续期」。
  const id = migrateProviderId(providerId);
  if (RELOGIN_PROVIDERS.has(id)) return isReloginRenewableMeta(id, meta);
  if (NATIVE_REFRESH_PROVIDERS.has(id)) return true;
  // 其余渠道（codebuddy-cn / codebuddy-intl）走 registry 里的通用 OAuth 刷新
  const resolved = provider || getProvider(id);
  return Boolean(resolved?.oauth);
}

export async function refreshToken(providerId, refreshTokenValue, fetchFn = directFetchStrict, meta = null) {
  // 没有 refresh_token 时是否还能刷：密码重登型（loomy）与 token-only 型（orcaterm）都可以，
  // 其余渠道没有 refresh_token 就无从刷新。
  const tokenOnly = TOKEN_ONLY_REFRESH_PROVIDERS.has(providerId);
  if (!refreshTokenValue && !usesReloginRenewal(providerId) && !tokenOnly) return null;
  if (tokenOnly && !meta?.accessToken) return null; // orcaterm 靠旧 accessToken 换新，缺了就没法刷
  // 去重键必须能区分「哪个账号」。
  //
  // ── 曾经的 bug ──────────────────────────────────────────────
  // 原先是 `refreshTokenValue ? provider:rt : provider:__relogin__`。对密码重登型
  // 渠道（loomy）来说 refreshTokenValue 恒为空，于是**所有 loomy 账号共用同一个
  // 键** `loomy:__relogin__`。同一时刻两个账号一起续期时，第二个会直接复用第一个
  // 的 in-flight promise —— 拿到的是**别人账号**的 session，回写后两个账号的
  // 凭据互相污染（表现为「一个账号能用、另一个莫名串号」）。
  //
  // 修正：用能唯一标识账号身份的信息参与组键。优先 loginid（密码重登型的天然主键），
  // 兜底用密码密文摘要；两者都没有时退回 provider 维度（此时本来就无从续期）。
  //
  // ── 对「每次续期都轮换 rt」的渠道够不够（N1 第 4 条核对）────────
  // 够。轮换发生在**续期成功之后**：一次调用从拿到 rt 快照到结束，键都是同一个
  // 值，因此同一账号的并发第二次续期必然命中同一个 in-flight promise（拿到同一
  // 个结果），不会用同一枚一次性 rt 打两次上游。下次续期时 rt 已换成新值 ——
  // 那本来就是一个新的「此刻有效的材料」，键换新正是期望行为（旧值已被消费，
  // 再拿旧值去请求只会得到「已被使用」）。
  const usedRt = usedRefreshTokenOf(providerId, refreshTokenValue, meta);
  const identity = usedRt
    || refreshTokenValue
    || (meta?.loginid ? String(meta.loginid) : "")
    || (meta?.accessToken ? `at:${String(meta.accessToken).slice(-24)}` : "")
    || (meta?.encPassword ? String(meta.encPassword).slice(-24) : "");
  const key = `${providerId}:${identity || "__nokey__"}`;
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = (async () => {
    try {
      return await doRefresh(providerId, refreshTokenValue, fetchFn, meta);
    } catch (err) {
      // ── 一次性 refresh token 的「已被使用」要区分两种成因（N2）────────
      // ① 凭据真的死了；② 并发轮换 —— A、B 各拿一份 rt 快照，A 先换成功，
      //    B 再拿旧的来换，上游就回「the refresh token has been used」/
      //    CodeArts STS5.1806。② 现在会把健康账号判死 6 小时并要求重登。
      // 处置：命中该文案时先重读库；库里的 rt 与本次用的不同 = ② → 直接采用
      // 库里的新凭据，不记失败、不判死；相同 = ① → 保持原判。
      if (err?.code === "credential_invalid") {
        const adopted = await adoptStoredCredentialAfterOneshotReuse(providerId, refreshTokenValue, meta, err);
        if (adopted) return adopted;
      }
      throw err;
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

/**
 * 「一次性 refresh token 已被使用」类错误的纯判据（N2）。
 *
 * 输入：错误文案 / 上游错误码 / 本次使用的 rt / 库里的 rt。
 * 输出三类：
 *   · `other`         —— 不是「已被使用」类错误，调用方的既有判据不动；
 *   · `adopt-stored`  —— 是「已被使用」类，但库里的 rt 已换成**另一个**值：
 *                        说明有别的调用方先换成功了（并发轮换），本次应采用库里
 *                        的新凭据，不记失败、不判死；
 *   · `invalid`       —— 是「已被使用」类，且库里的 rt 与本次用的相同（或读不到
 *                        库里的值）→ 凭据确实死了，保持 credential_invalid。
 *
 * ── 为什么「读不到库里的值」也算 invalid ──────────────────────
 * 无账号上下文（手工单刷 / 测试）时无法证明是并发轮换。宁可保持旧判据（会要求
 * 重登），也不要因为读不到库就把一个可能真的死了的凭据当成好账号反复用。
 *
 * ── 认的形态（**必须有 refresh token 语境**）─────────────────
 *   · 上游专用错误码：`STS5.1806`（CodeArts「这个 rt 已被用过」）；
 *   · 复用族错误码：`refresh_token_reused` / `token_reused`；
 *   · 「refresh token（/refresh_token）… has been used / 已被使用」同现。
 *
 * ★ 不再用裸的「已被使用」子串（审查 P2-1）：「该邀请码已被使用」
 *   「API key 已被使用」「兑换码已被使用」这类文案与 rt 复用无关，命中它们会
 *   把一次真实的凭据失效误判成并发轮换、让账号带着死凭据继续跑。
 *   同样 `refresh token ... used` 这种「used 前面什么都可以」的宽式也去掉了。
 */
export function classifyOneshotRefreshReuse({
  message = "",
  code = "",
  usedRefreshToken = "",
  storedRefreshToken = "",
} = {}) {
  const text = `${String(message || "")} ${String(code || "")}`.toLowerCase();
  const hasRefreshTokenContext = /refresh[_ ]?token/.test(text);
  // 「已被使用」的英文语序（复审 P2）：上游实际出现过多种时态/插入副词形态，
  //   the refresh token has been used
  //   the refresh token has already been used
  //   the refresh token was used          ← 过去式
  //   the refresh token was already used  ← 过去式 + 插入副词（复审点名的漏判处）
  //   refresh_token already been used
  // 早先的交替式 `(has been|has already been|was|already been)\s+used` 漏了
  // `was already used`（was 后面跟的是 already 而不是 used）。这里把「助动词 /
  // 系动词 + 可选 already / already been」显式列出，避免再靠脑补覆盖语序。
  // 漏判方向是安全的（走既有判死），但既然点名了就补齐。
  // **故意不收现在时 `is used`**：「refresh token is used for authentication」这类
  // 描述性文案不是在说「已被用过」，收进来会把真实凭据失效误判成并发轮换。
  const saysReused =
    /(?:has|had|was|were|been)(?:\s+already)?(?:\s+been)?\s+used|already\s+been\s+used|can\s+no\s+longer\s+be\s+used|已被使用|已经被使用/.test(text);
  const reuse =
    /sts5\.180[67]/.test(text)
    || /refresh[_ ]?token[_ ]?reused|token[_ ]?reused/.test(text)
    || (hasRefreshTokenContext && saysReused);
  if (!reuse) return "other";
  const used = String(usedRefreshToken || "");
  const stored = String(storedRefreshToken || "");
  if (!used || !stored) return "invalid";
  return used === stored ? "invalid" : "adopt-stored";
}

/**
 * CodeArts 凭据块的实际来源：**oauth.accessToken 载荷优先，其次 meta**。
 *
 * 必须与 `gateway/codearts.js::credentialFromMeta` 同一优先序 —— 那才是续期时
 * 真正被消费的那份一次性 refresh token。写成两份不同的取法会让 N2 的比较对象
 * 对不上（P0 的成因）。
 */
function codeartsCredentialOf({ accessToken = "", codeartsCredential = null } = {}) {
  const payload = String(accessToken || "");
  if (payload.startsWith("{")) {
    try {
      const parsed = JSON.parse(payload);
      if (parsed?.v === 1 && parsed.credential) return parsed.credential;
      if (parsed && typeof parsed === "object" && parsed.accessKeyId) return parsed;
    } catch {
      // 落到 meta 回退
    }
  }
  return codeartsCredential || null;
}

/**
 * 本次续期**实际发出去**的一次性 refresh token（按渠道）。
 *
 * ── 为什么不能一律用形参 refreshTokenValue（P0）───────────────
 * CodeArts 的 `oauth.refreshToken` 恒为常量 `"codearts-oauth"`（一个句柄占位，
 * 全仓无写入点），真正的一次性 rt 在**凭据块**里（`meta.codeartsCredential`
 * 或 `oauth.accessToken` 的 `{v:1,credential}` 载荷）。`refreshCodearts(meta)`
 * 吃的就是凭据块。所以「本次用了哪枚 rt」必须按渠道取，取法与续期实现一致；
 * 拿恒量去比对会永远「相同」→ 永远判死（线上 CodeArts STS5.1806 即此）。
 */
export function usedRefreshTokenOf(providerId, refreshTokenValue, meta = null) {
  if (providerId === "codearts") {
    const cred = codeartsCredentialOf({
      accessToken: meta?.accessToken || "",
      codeartsCredential: meta?.codeartsCredential || null,
    });
    return String(cred?.refreshToken || "");
  }
  // ★ 2026-12-04：StepCode 的 oauth.refreshToken 是**全局常量占位串**
  //   （"step-static-credential"，见 gateway/stepcode.js）。直接拿它当 in-flight
  //   去重键会让同一时刻续期的两个不同账号共享同一个 promise —— 与 loomy 的
  //   `loomy:__relogin__` 是同一个事故形态（B 号拿到 A 号的会话）。
  //   这里给每个账号一个唯一身份（accountId 优先，兜底模型 key 尾号）；
  //   它不是真 rt，不参与任何上游请求。
  if (providerId === "stepcode-cn" || providerId === "stepcode-intl") {
    const accountId = String(meta?.accountId || "").trim();
    if (accountId) return `acc:${accountId}`;
    const keyTail = String(meta?.accessToken || "").slice(-24);
    return keyTail ? `key:${keyTail}` : "";
  }
  return String(refreshTokenValue || "");
}

/**
 * 库里**当前**的一次性 refresh token（按渠道），取法与 usedRefreshTokenOf 对称。
 *
 * | 渠道 | rt 实际存放位置 |
 * |---|---|
 * | codearts | `oauth.accessToken` 的 `{v:1,credential}.refreshToken`，回退 `meta.codeartsCredential.refreshToken` |
 * | officeace | `oauth.refreshToken`（控制面一次性 rt，成功后轮换） |
 * | 其余（minimax / xiaohuanxiong / lobsterai / cline / autoclaw / qoder / accio / codex / claude / grok / kimicode / kimiwork / muse / museweb / amazonquick / codebuddy / trae） | `oauth.refreshToken` |
 * | orcaterm | 用 accessToken 换新（无独立 rt）：`oauth.refreshToken` 为空 → 判 invalid（该渠道不属「一次性复用」场景） |
 */
export function storedRefreshTokenOf(providerId, account, oauth) {
  if (providerId === "codearts") {
    const cred = codeartsCredentialOf({
      accessToken: oauth?.accessToken || "",
      codeartsCredential: account?.meta?.codeartsCredential || null,
    });
    return String(cred?.refreshToken || "");
  }
  return String(oauth?.refreshToken || "");
}

/**
 * 命中「一次性 rt 已被使用」时重读账号库并按判据决定本次结果（N2）。
 *
 * 返回 `null` 表示「不是并发轮换」——调用方保持原错误（credential_invalid）。
 * 返回值是 `sealOAuth` 认的续期结果形状：直接采用库里那份已由别的调用方换成的
 * 凭据（不消耗任何上游令牌，因此不可能再失败）。
 *
 * 只读账号库（`readAccounts` 读的是原子写入的文件，快照一致），不在这里写盘：
 * 落盘仍由调用方走锁内提交（维护任务 commitAccountPatches / 请求路径
 * persistAccountPatch），不会把并发写入覆盖掉。
 */
async function adoptStoredCredentialAfterOneshotReuse(providerId, usedRefreshToken, meta, err) {
  const accountId = String(meta?.accountId || "").trim();
  if (!accountId) return null; // 无账号上下文：拿不到库里的 rt，按 invalid 走
  if (classifyOneshotRefreshReuse({ message: err?.message, code: err?.upstreamCode }) === "other") {
    // 已由 catch 门控（只有 credential_invalid 才进来），这里再兜一层防止将来
    // 有人把判据挪走：非该类错误一律不拦截。
    return null;
  }
  let stored = null;
  try {
    const accounts = await readAccounts();
    stored = accounts.find((a) => a.id === accountId) || null;
  } catch {
    return null;
  }
  if (!stored) return null;
  // 库里的凭据是密文：必须解密后才能与本次使用的 rt 比较，也才能回给调用方。
  let oauth = null;
  try {
    oauth = openOAuth(keyringKey(), stored.oauth);
  } catch {
    return null;
  }
  // 两侧都按渠道取「真正的一次性 rt」：CodeArts 在凭据块里，其余在 oauth.refreshToken。
  const used = usedRefreshTokenOf(providerId, usedRefreshToken, meta);
  const storedRt = storedRefreshTokenOf(providerId, stored, oauth);
  const verdict = classifyOneshotRefreshReuse({
    message: err?.message,
    code: err?.upstreamCode,
    usedRefreshToken: used,
    storedRefreshToken: storedRt,
  });
  if (verdict !== "adopt-stored") return null;
  // 采用库里的凭据：到期时间继续用库里那个绝对时刻（sealOAuth 认 expiresAt），
  // 不把一份刚被别人写好的到期时间重置成本地缺省 1 天。
  return {
    accessToken: oauth?.accessToken || "",
    refreshToken: oauth?.refreshToken || usedRefreshToken,
    ...(stored?.oauth?.expiresAt ? { expiresAt: stored.oauth.expiresAt } : {}),
    // CodeArts 的凭据块在 meta 里（oauth 载荷只是镜像）：漏了它 oauth 是新的、
    // meta 还是旧的一次性 rt → 下次续期照旧 STS5.1806（2026-10-27 线上实锤）。
    ...(providerId === "codearts" && stored?.meta?.codeartsCredential
      ? { metaPatch: { codeartsCredential: stored.meta.codeartsCredential } }
      : {}),
    // OfficeAce 控制面短期材料也在 meta 里：采用库里的 rt 时同步带回控制面 AK/SK/STS。
    ...(providerId === "officeace" && stored?.meta?.accessKeyId
      ? {
          metaPatch: {
            accessKeyId: stored.meta.accessKeyId,
            secretAccessKey: stored.meta.secretAccessKey || "",
            securityToken: stored.meta.securityToken || "",
            projectId: stored.meta.projectId || "",
            expiresAt: stored.meta.expiresAt || "",
          },
        }
      : {}),
    // 供调用方/测试区分「本次没有真的打上游换到新凭据」
    adoptedStored: true,
  };
}

const REFRESH_VIA_RELAY_HOSTS = new Set([
  "auth.x.ai",          // Grok：国内直连不通
  "auth.meta.com",      // Muse：同上
  "auth.kimi.com",      // Kimi 设备码
  "auth.openai.com",    // Codex SIWC
  "oauth2.googleapis.com", // Antigravity：服务器直连 oauth2.googleapis.com 被墙（登录修复批 L2）
  // ★ 2026-12-04（批 A 审查 P2-4）：StepCode 的会话刷新端点。登录（选了中继时）
  // 已走中继（init/poll 用 directFetch，命中登录作用域），若刷新恒直连，国内
  // 直连不通的机器上会出现「登录能成、刷新必败」。同一账号的登录 / 对话 / 刷新
  // 应走同一出口；只有用户**显式**给账号绑了中继才会启用（doRefresh 的
  // effFetchFn 只在 fetchFn === directFetchStrict && meta.relayId 时切中继），
  // 未绑定仍是严格直连。凭据是 30 分钟的会话 JWT，不是模型 key。
  "platform.stepfun.com",
  "platform.stepfun.ai",
]);

/**
 * 判断某个续期端点是否允许经中继。
 * 只有显式列入 REFRESH_VIA_RELAY_HOSTS 的 host 才返回 true。
 *
 * ★ 导出只为可测（行为测试直接断言 mayRelayRefresh(
 *   "https://oauth2.googleapis.com/token") === true）。判定逻辑本身不外扩。
 */
export function mayRelayRefresh(rawUrl) {
  try {
    return REFRESH_VIA_RELAY_HOSTS.has(new URL(rawUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 构造「按目标域过滤」的中继 fetcher：命中白名单才走中继，否则仍严格直连。
 *
 * 为什么不能整个 fetcher 换掉：一次 doRefresh 里可能既有允许经中继的端点
 * （auth.x.ai），也有必须直连的端点（同一渠道的其它域）。按 URL 逐个判定
 * 才能既解决被墙问题，又不多送一份凭据出去。
 *
 * 中继不可读 / 已停用 → 返回原 fetcher（严格直连），错误在请求层显形。
 */
async function relayRefreshFetcher(relayId, fallback) {
  try {
    const { getRelay } = await import("../store/relays-store.js");
    const { relayFetch } = await import("../relays/client.js");
    const relay = await getRelay(relayId);
    if (!relay || relay.enabled === false) return fallback;
    return (url, init) => (mayRelayRefresh(url) ? relayFetch(relay, url, init) : fallback(url, init));
  } catch {
    return fallback;
  }
}

async function doRefresh(providerId, refreshTokenValue, fetchFn, meta = null) {
  const provider = getProvider(providerId);
  if (!provider) return null;

  // 账号绑了中继且调用方没指定通道时，**仅**对国内直连不通的 OAuth 端点经中继出海。
  //
  // ── 为什么要按域白名单收窄（2026-11-04，审计 P0）────────────────
  // 上一版这里写成 `if (fetchFn === directFetchStrict && meta?.relayId)`，
  // 效果是「账号绑了中继 → 所有续期都走中继」。而 refreshMeta() 会把
  // account.relayId 塞进每一次续期调用，于是 minimax / codex / claude /
  // grok / kimicode / codebuddy 通用 oauth / muse mint / museweb provision
  // 的**续期凭证全部发给中继机器**——与本文件开头「refresh 永远严格直连」
  // 的注释直接矛盾，属于注释撒谎且真的泄露凭据。
  //
  // 现在的规则：只有落在 REFRESH_VIA_RELAY_HOSTS 里的端点才允许经中继，
  // 其余一律严格直连。名单只收「国内确实打不开、且中继是唯一可用通道」的
  // 那几家，并且必须由用户显式给该账号绑中继才会启用。
  let effFetchFn = fetchFn;
  if (fetchFn === directFetchStrict && meta?.relayId) {
    effFetchFn = await relayRefreshFetcher(meta.relayId, fetchFn);
  }
  const D = effFetchFn;

  if (providerId === "minimax") {
    try {
      const form = new URLSearchParams();
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", refreshTokenValue);
      form.set("client_id", "mcode-public");
      form.set("scope", "agent.default");
      form.set("audience", "agent-backend");
      const res = await D("https://account.minimax.cn/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        // refresh_token 被上游吊销（invalid_grant）→ 凭证永久失效，重试无用。
        // 向调用方抛 credential_invalid：账号状态打 credential_invalid，面板可见需重新授权。
        const detail = await res.text().catch(() => "");
        if (/invalid_grant|can no longer be used|invalid_refresh_token/i.test(detail)) {
          let parsed = null;
          try {
            parsed = JSON.parse(detail);
          } catch {
            parsed = null;
          }
          const reason = String(parsed?.error_description || parsed?.error || detail).trim().slice(0, 120);
          const err = new Error(`MiniMax refresh_token 已失效（HTTP ${res.status}）${reason ? `：${reason}` : ""}，需重新授权`);
          err.code = "credential_invalid";
          if (parsed?.error) err.upstreamCode = String(parsed.error);
          throw err;
        }
        return null;
      }
      const data = await res.json().catch(() => null);
      if (!data?.access_token) return null;
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || refreshTokenValue,
        expiresIn: Number(data.expires_in) || 3600,
      };
    } catch (err) {
      if (err?.code === "credential_invalid") throw err;
      return null;
    }
  }

  if (providerId === "xiaohuanxiong") {
    // 续期请求按参考实现（raccoon/refresh.rs::request）带上
    // `Authorization: Bearer <当前 access token>` —— 参考里调用上下文恒定有
    // access token，所以它恒发这个头；**上游是否强制要求未验证**，这里没有
    // 反证也没有正证。本仓在拿不到旧 access token 的入口（如只有 refresh_token
    // 的 401 强刷）不发该头，避免谎报一个空的 Bearer 身份。
    // meta 由 refreshMeta() 拼好，accessToken 通常已在里面。
    // 失败分类（credential_invalid）由 refreshXiaohuanxiong 自己抛，这里不吞。
    const { refreshXiaohuanxiong } = await import("../gateway/xiaohuanxiong.js");
    return refreshXiaohuanxiong(refreshTokenValue, meta || {});
  }
  if (providerId === "lobsterai") {
    // ★ 必须把 meta 传进去：refresh 请求体要带 uuid / firstKeyfrom / latestKeyfrom
    //   （这三个是登录时客户端生成、随凭据持久化的），只凭 refreshToken 续期会失败。
    //   注意 latestKeyfrom **不更新**（对齐 Go：它恒为登录时刻的值），
    //   所以这里没有 metaPatch —— 第一次写进 meta 之后就不再改。
    const { refreshLobsteraiToken } = await import("../gateway/lobsterai.js");
    const { directFetch } = await import("../net/direct-fetch.js");
    try {
      const out = await refreshLobsteraiToken({ meta: meta || {}, refreshToken: refreshTokenValue }, directFetch);
      return {
        accessToken: out.accessToken,
        refreshToken: out.refreshToken,
        ...(out.expiresAt ? { expiresAt: out.expiresAt } : {}),
      };
    } catch (err) {
      if (err?.invalid === true) {
        throw Object.assign(new Error(err.message), { code: "credential_invalid" });
      }
      return null;
    }
  }
  if (providerId === "cline-free" || providerId === "cline-pass") {
    const { refreshCline } = await import("../gateway/cline.js");
    return refreshCline(refreshTokenValue);
  }
  if (providerId === "autoclaw-cn" || providerId === "autoclaw-global") {
    const { autoclawRefresh } = await import("../gateway/autoclaw.js");
    return autoclawRefresh(providerId, refreshTokenValue, meta || {});
  }
  if (providerId === "kimiwork") {
    // KimiWork：Connect RPC RefreshToken。只刷账号 token 对，不重建 modelApiKey
    //（每次刷新都建新 key 会让账号下 key 无限累积）。
    const { kimiworkRefresh } = await import("../gateway/kimiwork.js");
    try {
      return await kimiworkRefresh(refreshTokenValue, meta || {});
    } catch (err) {
      if (err?.code === "credential_invalid") throw err;
      return null;
    }
  }
  if (providerId === "trae" || providerId === "trae-intl") {
    // 区域必须传下去（审计 F7）：国际账号的 refresh token 是在国际体系签发的，
    // 落到 CN 端点（api.trae.com.cn）续期必败；登录路径 exchangeTraeFromCallback
    // 一直传 providerId，只有这里漏了。
    // authClientId 是「这张 refreshToken 当初在哪个 OAuth 应用 mint 的」（上游
    // ExchangeToken 响应回显、登录/续期时落进 meta）。续期必须优先用它，否则
    // 上游回 400 10101 refresh token is not matched to the client（审计 F6）。
    const { refreshTrae } = await import("../gateway/trae.js");
    return refreshTrae(refreshTokenValue, providerId, {
      authClientId: String(meta?.authClientId || "").trim(),
    });
  }
  if (providerId === "qoder-cn" || providerId === "qoder-intl") {
    const { refreshQoder } = await import("../gateway/qoder.js");
    return refreshQoder(providerId, refreshTokenValue);
  }
  if (providerId === "qwenwork") {
    const { refreshQwenwork } = await import("../gateway/qwenwork.js");
    return refreshQwenwork(refreshTokenValue, D);
  }
  if (providerId === "stepcode-cn" || providerId === "stepcode-intl") {
    // ★ 2026-12-04：StepCode 桌面端 —— **刷的是账号会话，不是模型凭据**。
    //
    // 模型 api_key 永不过期且不可刷新（官方 refreshStepOAuth 只认占位串并原样
    // 返回 credentials）；额度/活动 RPC 用的是 meta.oasis 里那对 access/refresh
    // JWT，走 Passport RefreshToken 独立刷新（gateway/stepcode.js）。
    //
    // 因此：
    //   · 结果**只带 metaPatch**，不带 accessToken/refreshToken ——
    //     accounts/store.js::applyRefreshResult 见到无 token 的结果不会改写 oauth，
    //     模型 key 与它的到期时刻原样不动（不许手写 sealOAuth）。
    //   · oasis 缺失 / 已标 dead → 无从刷新，返回 null 走降级。
    //   · unredeemable（上游回 mode≠2）**只把会话标死**，绝不抛
    //     credential_invalid：会话死了 ≠ 账号死了，判死会把能对话的 key 废掉。
    //   · transient（任何非 2xx / 形状不对 / 缺 mode）→ null，下次再试。
    //
    // 通道：D（与 qwenwork 同款；该函数的 D 默认是 directFetchStrict，
    // 只有 REFRESH_VIA_RELAY_HOSTS 里国内直连不通的域才经中继）。
    const oasis = meta?.oasis && typeof meta.oasis === "object" ? meta.oasis : null;
    if (!oasis || oasis.dead === true) return null;
    if (!oasis.accessToken || !oasis.refreshToken || !oasis.deviceId || !oasis.appId) return null;
    const { refreshStepcodeSession } = await import("../gateway/stepcode.js");
    try {
      const next = await refreshStepcodeSession({
        providerId,
        session: {
          accessToken: String(oasis.accessToken),
          refreshToken: String(oasis.refreshToken),
          deviceId: String(oasis.deviceId),
          appId: String(oasis.appId),
        },
        fetchFn: D,
      });
      return {
        metaPatch: {
          oasis: {
            accessToken: next.accessToken,
            refreshToken: next.refreshToken,
            deviceId: next.deviceId,
            appId: next.appId,
            accessExpiresAt: next.accessExpiresAt,
            refreshExpiresAt: next.refreshExpiresAt,
            dead: false,
          },
        },
      };
    } catch (err) {
      if (err?.failure === "unredeemable") {
        // 只标会话失效：保留 key，账号保持 valid/enabled。
        return {
          metaPatch: {
            oasis: { ...oasis, dead: true },
          },
        };
      }
      // ★ 2026-12-04（批 A 审查 P2-5）：官方 login-refresh.ts 的语义是「除 mode≠2
      // 外**一切**失败都是 transient」。这里原先对 failure 既非 unredeemable 也非
      // transient 的异常直接 throw（维护任务会记 lastRefreshError，而官方是静默
      // 降级）。现在统一按 transient 处理：记一条 warn 便于排障，返回 null 让调用方
      // 保留旧会话（下次再试）。账号与 meta 都不动，绝不判死。
      logWarn("oauth", `StepCode 账号会话刷新失败（按 transient 处理）：${providerId} ${err?.message || err}`);
      return null;
    }
  }
  if (providerId === "accio" || providerId === "accio-cn") {
    // Accio 的 accessToken/refreshToken 是不透明串，正常导入即可续期；
    // refreshTokenValue 为空说明是纯 accessToken 导入，无从续期（返回 null 走降级）。
    // 续期响应若回 sgcookie，refreshAccio 会以 metaPatch 返回，调用方的
    // applyRefreshResult 把 oauth 与 metaPatch 一起落盘（参考 refresh.rs 的口径）。
    const { refreshAccio } = await import("../gateway/accio.js");
    return refreshAccio({ accessToken: meta?.accessToken || "", refreshToken: refreshTokenValue, providerId });
  }
  if (providerId === "codearts") {
    // CodeArts 的「refresh」是一次性 refresh token + PKCE verifier + DPoP 私钥
    // 三件一起换新的短期 AK/SK/STS。凭据整块存在 meta.codeartsCredential
    // （accessToken 载荷是它的镜像），凭据句柄为空就无从续期。
    // 单飞由本模块的 inFlight 表承担（同 refreshToken 只发一次）——上游的
    // refresh token 是**一次性**的，换第二次会被拒甚至作废整份授权。
    const { refreshCodearts } = await import("../gateway/codearts.js");
    return refreshCodearts(meta || {});
  }
  if (providerId === "officeace") {
    // OfficeAce 控制面临时凭据（约 2 小时）：一次性 refresh token + 登录那把
    // DPoP 私钥 + client_id 换新的 AK/SK/STS。续期材料：oauth.refreshToken
    // （由分派点传入）+ meta 里平铺的 dpopKeyPair/accessKeyId 等。
    // 单飞由本模块的 inFlight 表承担（一次性令牌换第二次必拒）。
    const { refreshOfficeAce } = await import("../gateway/officeace.js");
    return refreshOfficeAce(meta || {}, refreshTokenValue);
  }
  if (providerId === "loomy") {
    // Loomy 不发 refresh_token，续期=用保存的密码重新登录（见 login-flows.js）。
    const { renewLoomySession } = await import("./login-flows.js");
    return renewLoomySession({ meta: meta || {} });
  }
  if (providerId === "monkeycode" || providerId === "monkeycode-intl") {
    // MonkeyCode 上游**没有 refresh 接口**（2026-11 实测 8 个候选端点全 404，
    // 而 status/wallet/subscription 都是 200 证明 session 有效；普通请求也不
    // 下发 Set-Cookie，即不会滑动续期）。session 是 30 天硬限制。
    //
    // 唯一能拿新 session 的方式就是重新登录，与 Loomy 同一套模式。
    // 要求 meta 里有 email + encPassword（密码登录录入的账号才有；
    // 微信扫码/短信登录的账号 has_password=false，无从重登）。
    const { renewMonkeycodeSession } = await import("../gateway/monkeycode-login.js");
    const base = providerId === "monkeycode-intl" ? "https://monkeycode-ai.net" : "https://monkeycode-ai.com";
    return renewMonkeycodeSession(meta || {}, base);
  }
  if (providerId === "antigravity") {
    // Google OAuth 标准刷新：client_id/secret + refresh_token 换新 token。
    // 此前 gateway/antigravity.js 里已有 refreshAntigravity，但没接进本表，
    // 等于「有实现、永远不被调用」——token 一过期就只能重登。
    // ★ 通道显式传 D（登录修复批 L2）：D 是按域白名单的 fetcher ——
    //   oauth2.googleapis.com 在 REFRESH_VIA_RELAY_HOSTS 里，账号绑了中继才出海，
    //   否则仍是严格直连（D === directFetchStrict）。
    const { refreshAntigravity } = await import("../gateway/antigravity.js");
    return refreshAntigravity(refreshTokenValue, D);
  }
  if (providerId === "orcaterm") {
    // 特殊：上游按 **旧 accessToken** 换新 token，没有独立 refresh_token。
    // 因此这里传的不是 refreshTokenValue，而是 meta 里的 accessToken。
    const { refreshOrcaterm } = await import("../gateway/orcaterm.js");
    return refreshOrcaterm(meta?.accessToken || "", meta || {});
  }

  // ── CPA 六渠道的 OAuth 续期（迁自 research/cpa/internal/auth/*，参数逐字段核对）──
  if (providerId === "codex") {
    // SIWC：刷新必须带**登录回调里发的 issued client_id**（meta.clientId），
    // 缺了就只能重新登录。resource 常量与授权时一致。
    const clientId = String(meta?.clientId || "").trim();
    if (!clientId) return null;
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("client_id", clientId);
    form.set("refresh_token", refreshTokenValue);
    form.set("resource", "https://api.openai.com/v1");
    const res = await D("https://auth.openai.com/api/accounts/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
    });
    if (!res.ok) return await oauthRefreshFailure(res, "Codex");
    const data = await res.json().catch(() => null);
    if (!data?.access_token || !data?.refresh_token) return null;
    return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: Number(data.expires_in) || 3600 };
  }
  if (providerId === "claude") {
    // Claude Code：JSON 体（不是 form），scope 必须回传；端点是 platform.claude.com。
    const res = await D("https://platform.claude.com/v1/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        "User-Agent": "axios/1.15.2",
      },
      body: JSON.stringify({
        client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
        grant_type: "refresh_token",
        refresh_token: refreshTokenValue,
        scope: "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
      }),
    });
    if (!res.ok) return await oauthRefreshFailure(res, "Claude");
    const data = await res.json().catch(() => null);
    if (!data?.access_token) return null;
    return { accessToken: data.access_token, refreshToken: data.refresh_token || refreshTokenValue, expiresIn: Number(data.expires_in) || 3600 };
  }
  if (providerId === "grok") {
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("client_id", "b1a00492-073a-47ea-816f-4c329264a828");
    form.set("refresh_token", refreshTokenValue);
    const res = await D("https://auth.x.ai/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
    });
    if (!res.ok) return await oauthRefreshFailure(res, "Grok");
    const data = await res.json().catch(() => null);
    if (!data?.access_token) return null;
    return { accessToken: data.access_token, refreshToken: data.refresh_token || refreshTokenValue, expiresIn: Number(data.expires_in) || 3600 };
  }
  if (providerId === "kimicode") {
    const { KIMI_CODE_OAUTH, kimiCodeIdentityHeaders, kimiCodeOAuthHost } = await import("../gateway/kimi-coding.js");
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("client_id", KIMI_CODE_OAUTH.clientId);
    form.set("refresh_token", refreshTokenValue);
    const res = await D(`${kimiCodeOAuthHost(meta || {})}${KIMI_CODE_OAUTH.tokenPath}`, {
      method: "POST",
      headers: {
        ...kimiCodeIdentityHeaders(meta || {}),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    if (!res.ok) return await oauthRefreshFailure(res, "Kimi");
    const data = await res.json().catch(() => null);
    if (!data?.access_token) return null;
    return { accessToken: data.access_token, refreshToken: data.refresh_token || refreshTokenValue, expiresIn: Number(data.expires_in) || 3600 };
  }
  if (providerId === "muse") {
    // Muse 的「续期」= 拿 DCA token 重新换一把 minted key。refreshToken 字段
    // 存的就是 DCA token（dca: 前缀）；纯 API Key 导入的账号没有 DCA，无从续期。
    if (!refreshTokenValue || !String(refreshTokenValue).startsWith("dca:")) return null;
    const { mintMuseApiKey } = await import("../gateway/muse.js");
    try {
      const minted = await mintMuseApiKey(refreshTokenValue, { fetchFn: D });
      return { accessToken: minted.apiKey, refreshToken: refreshTokenValue, expiresIn: 30 * 24 * 3600, metaPatch: { baseUrl: minted.baseUrl } };
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) {
        const e = new Error("Muse DCA token 已失效，需重新登录");
        e.code = "credential_invalid";
        throw e;
      }
      return null;
    }
  }
  if (providerId === "museweb") {
    // MuseWeb 的凭据主体是 Cookie（长效，数月），但要周期性刷新派生凭据：
    //   ① Noise 通道的 notary token 有有效期（前端按 JWT restrictions 判过期）
    //   ② vmId 可能因 VM 重建而变
    // ★ 只有 **401** 才是 Cookie 失效（gateway/museweb.js 映射成 credential_invalid）。
    //   403 按 M1 的口径是「出口 / 地区受限」（museweb_session_forbidden），
    //   原样上抛由维护任务按普通失败记录 —— 否则一次地区限制会让账号被标成
    //   credential_invalid 并按 F5 的退避停摆 6 小时。
    //
    // 维护任务手里的 meta 是本轮开头的快照；对话路径可能刚把轮换后的 Cookie
    // 落盘。有 accountId 就重读库里的最新副本，优先用它 —— 拿旧 Cookie 去
    // /api/session 会被上游按已轮换处理。
    let metaSnapshot = meta || {};
    if (meta?.accountId) {
      try {
        const latest = (await readAccounts()).find((a) => a.id === meta.accountId);
        if (latest?.meta?.cookie) metaSnapshot = { ...metaSnapshot, cookie: latest.meta.cookie };
      } catch {
        // 读库失败（损坏 / 无权限）时按快照继续：续签可能仍成功，失败会被下面归类。
      }
    }
    const cookie = String(metaSnapshot.cookie || refreshTokenValue || "").trim();
    if (!cookie) {
      const err = new Error("MuseWeb 缺少 Cookie，无法刷新 VM/Noise 派生凭据");
      err.code = "museweb_refresh_failed";
      throw err;
    }
    const { provisionMuseWebCredentials } = await import("../gateway/museweb.js");
    try {
      const provisioned = await provisionMuseWebCredentials(cookie, {
        fetchFn: D,
        accountId: meta?.accountId || "",
      });
      // 三份副本一起换成**实际使用**的 Cookie（可能已被上游轮换）。
      const activeCookie = provisioned.cookie || cookie;
      return {
        accessToken: activeCookie, // chat 时 Cookie 就是凭据
        refreshToken: activeCookie,
        expiresIn: 12 * 3600,
        metaPatch: { cookie: activeCookie, vmId: provisioned.vmId, notaryToken: provisioned.notaryToken || "", lastProvisionError: "" },
      };
    } catch (err) {
      // 只有上游**明确拒绝**这个 Cookie（401 → credential_invalid）才判失效。
      // 写成 `status === 401 || status === 403` 会把「出口 / 地区受限」
      // （museweb_session_forbidden，403）也当成 Cookie 失效 → 账号被钉死
      // 并停摆 6 小时。403 原样上抛（保留 err.code / err.status）。
      if (err?.code === "credential_invalid" || err?.status === 401) {
        const e = new Error("MuseWeb Cookie 已失效，需重新粘贴 Cookie 登录");
        e.code = "credential_invalid";
        throw e;
      }
      // VM 尚未分配、retryable、checkpoint、网络失败都不是 refresh_token 失效。
      // 保留原始错误给维护任务和面板，不能吞成 null 后统一误报「重新登录」。
      throw err;
    }
  }

  if (providerId === "amazonquick") {
    // Amazon Quick（AWS sso-oidc）：POST https://oidc.<region>.amazonaws.com/token
    // JSON body {clientId, clientSecret, grantType:"refresh_token", refreshToken}
    //（store.go:947-1023 逐字）。
    //
    // ★ 判死口径（逐条对齐参考实现 EnsureFresh / store.go:651-664 与本仓 401 分支）：
    //   · 只有上游**明确拒绝**这个 grant（invalid_grant / invalid_client /
    //     unauthorized_client / access_denied / expired_token，且是 4xx）才抛
    //     credential_invalid —— 那是「换不出来了」的唯一证据；
    //   · 5xx / 429 / 网络错误 / 超时 / 响应体不是 JSON → 保留原始错误抛出，
    //     调用方（维护任务）记 lastRefreshError、保留账号；
    //   · 参考实现本身从不因续期失败判死（只 MarkCooldown 2 分钟），所以本仓
    //     这层判定必须比它更保守，不能把临时故障升级成停号。
    const { refreshOidcToken, openClientSecret, oidcBaseForRegion, inferRegion } =
      await import("../gateway/amazonquick-login.js");
    // 材料从 meta 取（clientSecret 是加密的 clientSecretSealed；明文只在
    // 手工导入的老账号里出现，openClientSecret 两种都认）。
    const metaObj = meta || {};
    const clientId = String(metaObj.clientId || "").trim();
    const clientSecret = openClientSecret(metaObj);
    const region = String(metaObj.region || "").trim() || inferRegion(metaObj.tenantUrl, clientId);
    if (!clientId || !clientSecret || !refreshTokenValue) {
      // 材料不齐 = 无从续期，不是「凭据失效」。返回 null 让调用方保留旧 token。
      return null;
    }
    const out = await refreshOidcToken({
      oidcBase: oidcBaseForRegion(region),
      clientId,
      clientSecret,
      refreshToken: refreshTokenValue,
      // 续期永远严格直连（directFetchStrict 已是本函数的默认 fetchFn）：
      // clientSecret + refresh_token 是长期主凭证，绝不发给中继机器。
      fetchFn: D,
    });
    return {
      accessToken: out.accessToken,
      // 响应带新 refreshToken 才替换（store.go:1019-1021 逐字同款）
      refreshToken: out.refreshToken || refreshTokenValue,
      expiresIn: out.expiresIn,
    };
  }

  if (!provider.oauth) return null;
  try {
    const res = await D(provider.oauth.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": provider.oauthUserAgent,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": provider.host,
        "X-Refresh-Token": refreshTokenValue,
        "X-Auth-Refresh-Source": "plugin",
        "X-Product": "SaaS",
      },
      body: "{}",
      signal: AbortSignal.timeout(20_000),
    });
    // ── 失败分类（审计 F2）──────────────────────────────────────
    // 通用分支（codebuddy-cn / codebuddy-intl 唯一走这里）此前 `if (!res.ok)
    // return null;`：refresh_token 被吊销时也只是一句「续期失败」，维护任务每
    // 10 分钟拿死令牌打一次上游，永不进 6 小时退避、面板也没有「需重新登录」。
    // 判死口径**只认上游明确说令牌不认了**的形态（invalid_grant 一族），不扩大到
    // 401/403 本身：上游 endpoint 指错站点、临时风控、代理层 401 都可能回 401，
    // 把它们判死会重演「一次抖动批量杀号」。5xx / 429 / 网络错误一律瞬时失败。
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      if (genericOAuthDeadGrant(res.status, detail)) {
        const err = new Error(`${provider.id} refresh_token 已失效（HTTP ${res.status}），需重新登录`);
        err.code = "credential_invalid";
        throw err;
      }
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!data || data.code !== 0 || !data.data?.accessToken) return null;
    return {
      accessToken: data.data.accessToken,
      refreshToken: data.data.refreshToken || refreshTokenValue, // 响应给新值则替换，否则保留旧值
      expiresIn: data.data.expiresIn,
    };
  } catch (err) {
    if (err?.code === "credential_invalid") throw err;
    return null;
  }
}

/**
 * 通用 OAuth 分支（codebuddy 系）的「refresh_token 真的死了」判据。
 *
 * 只认「明确的 invalid_grant 族错误码」，不看 HTTP 状态码本身
 * （401/403 也可能来自端点指错站点 / 风控 / 代理，判死会误杀健康账号）。
 * 参考实现（_ref-agent2providers/.../workbuddy/auth.rs::refresh_session）对这个
 * 端点没有做 invalid_grant 细分，只回 4xx 原文；本仓比它多这一层分类是为了让
 * 死令牌进 6 小时退避（见 account-maintenance.js::shouldBackOffRefreshRetry）。
 *
 * ★ 429 一律不算（审查 P1-2）：限流是「现在不让刷」，不是「令牌不认了」；
 *   上游限流时若复用同一份错误体（例如带 invalid_grant 文案），判死会让账号
 *   进 6 小时退避并被面板标「需重新登录」。测试实证 429 + invalid_grant 判死过。
 *   只保留其它 4xx（400/401/403…）：401 本身不判死，但 body 明确说令牌无效时判。
 *
 * 认的形态（大小写无关）：invalid_grant / invalid_refresh_token /
 * refresh_token_reused / refresh_token_expired / token_revoked。
 */
function genericOAuthDeadGrant(status, detail) {
  if (status === 429) return false;
  if (!(status >= 400 && status < 500)) return false;
  return /invalid_grant|invalid_refresh_token|refresh_token_reused|refresh_token_expired|token_revoked/i.test(String(detail || ""));
}

/**
 * OAuth 刷新失败的统一分类：只有上游明确说「这个 refresh_token 不认了」
 * （invalid_grant / access_denied / expired）才抛 credential_invalid 判死账号；
 * 其余（网络抖动、5xx、限流）返回 null 走降级，调用侧保留账号只换号。
 */
async function oauthRefreshFailure(res, label) {
  const detail = await res.text().catch(() => "");
  if (/invalid_grant|access_denied|expired_token|invalid_request\b/i.test(detail) && res.status >= 400 && res.status < 500) {
    const err = new Error(`${label} refresh_token 已失效（HTTP ${res.status}），需重新登录`);
    err.code = "credential_invalid";
    throw err;
  }
  return null;
}
