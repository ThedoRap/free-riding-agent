import {
  readAccounts,
  keyringKey,
  openOAuth,
  applyRefreshResult,
  commitAccountPatches,
  migrateProviderId,
} from "../../accounts/store.js";
import { refreshToken as doRefresh, refreshMeta, isReloginRenewableMeta } from "../../accounts/refresh.js";
import { logInfo, logWarn } from "../../gateway/logbuf.js";
import { jwtExpSeconds } from "../../util/token.js";

// 纯函数实现已搬到 accounts/store.js（与 commitAccountPatches 同处，锁内外共用
// 一份合并口径）；这里只保留同名导出，调用方（测试/其它服务）无需改动。
export { applyMaintenancePatches } from "../../accounts/store.js";

/**
 * 账号维护：提前刷新即将过期的 token，避免账号卡长时间显示 expired。
 * 只在后台做，不在页面请求路径里阻塞；失败不标记 credential_invalid。
 *
 * ── 为什么窗口是 24 小时而不是 15 分钟 ──────────────────────
 * 原先是 15 分钟：只有「15 分钟内就要过期」的账号才会被续。这个窗口对
 * CodeBuddy 这种 accessToken 活 30 天的渠道几乎等于不存在 —— 一旦那 15 分钟里
 * 恰好撞上服务重启、上游抖动或一次 5xx，账号就直接跨过到期时刻变成 expired，
 * 且要等下一轮（10 分钟后）才重试，那时已经过期。用户侧看到的就是
 * 「很多账号莫名失效」。改成 24 小时窗口后，每个账号在过期前有约 144 次
 * 重试机会，单次失败不再等于永久失效。
 *
 * ── 成功即落盘（2026-11-25）──────────────────────────────────
 * 原先整轮的续期结果攒到循环结束才一次性落盘，而循环最长可达数分钟
 * （≤40 个账号 × 网络往返）。期间进程重启（部署 / 崩溃）→ 本轮已在上游
 * **轮换过**的 refresh_token 全部丢失，库里留的是已被消费的旧值 —— MiniMax
 * 的 `invalid_grant: this refresh token can no longer be used` 正是会得到
 * 这句话的一类原因。现在每个账号续期成功就立即 `commitAccountPatches`
 * （锁内重读、只合并本次续期的 metaPatch 键），轮末只补落失败的补丁。
 *
 * ── 失败也要留证 ────────────────────────────────────────────
 * 原来上游拒绝续期只返回 null，日志里什么都没有。现在把失败原因（含上游
 * 错误码）记进 lastRefreshError 并写日志，账号卡片上能看到「为什么没续上」。
 * 上游明确答复「需重新授权」（抛 credential_invalid）的账号进 6 小时退避，
 * 不再每 10 分钟重试一次；用户重新登录会清掉 lastRefreshError，自然恢复。
 */

const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
const MUSEWEB_DERIVED_REFRESH_INTERVAL_MS = 12 * 60 * 60_000;

/**
 * MuseWeb 的 oauth 时钟跟踪的是 12 小时派生凭据，不是长期 Cookie。
 * 24 小时临期窗口会让它每轮都命中，因此成功后 12 小时内不重复刷新；
 * VM 尚未分配时不节流，保留后台自动恢复机会。
 */
export function shouldThrottleMuseWebRefresh(account, now = Date.now()) {
  if (account?.provider !== "museweb" || !account?.meta?.vmId) return false;
  const obtainedAt = Date.parse(account?.oauth?.obtainedAt || "");
  if (!Number.isFinite(obtainedAt)) return false;
  const age = now - obtainedAt;
  return age >= 0 && age < MUSEWEB_DERIVED_REFRESH_INTERVAL_MS;
}

/**
 * Amazon Quick 的续期提前量节流：距到期不足 600 秒才刷。
 *
 * ── 为什么必须单独节流
 *   本仓维护任务的窗口是 24 小时、每 10 分钟一轮。Quick 的 access_token 默认
 *   只活 1 小时，于是「24 小时内到期」对它**每一轮都成立** —— 不加节流就是
 *   每 10 分钟刷一次，一小时被刷 6 次，把 sso-oidc 打成限流。
 *   参考实现只要求「距到期不足 refresh_lead（600s）才刷」
 *   （config.go:47 / store.go:617 / :640）。这里用同一个判据。
 *
 * ── 判据取 oauth.expiresAt 而不是 obtainedAt
 *   expiresAt 是上游 expiresIn 算出来的**真到期时刻**；obtainedAt 只是本地
 *   记录动作的时间。手工导入带 access_token_expiry 时前者也更准。
 *
 * 返回 true = 还没到提前量，本轮不要刷。
 * 缺 expiresAt（导入时没给）→ false（不节流，让维护任务自己判断窗口）。
 */
const AMAZONQUICK_REFRESH_LEAD_MS = 600_000;

/**
 * 「上游明确答复需重新授权」的退避窗口。
 *
 * 这类失败（`doRefresh` 抛 `credential_invalid`：invalid_grant / invalid_client /
 * access_denied 等）重试再多次也不会变好 —— 唯一的修法是用户重新登录。
 * 原先维护任务每 10 分钟照刷一次，等于用已消费的 refresh_token 反复打上游，
 * 既放大风控（MiniMax 会直接回 `this refresh token can no longer be used`），
 * 也在日志里刷出无穷的失败记录。改成 6 小时内不再重试。
 */
const CREDENTIAL_INVALID_BACKOFF_MS = 6 * 60 * 60_000;

/**
 * 该账号本轮是否应当跳过续期（上游已明确说过「需重新授权」）。
 *
 * 判据：`lastRefreshError.code === "credential_invalid"` 且距 `lastRefreshError.at`
 * 不足 6 小时 → true。只认这个错误码；5xx / 超时 / 网络错误等其它失败维持每轮
 * 重试（那些重试是有意义的）。`at` 缺失 / 解析失败 → 不退避（宁可重试一次，
 * 也不要因为一条坏记录让账号永久停在失效态）。用户重新登录会清掉
 * lastRefreshError，退避自然结束。
 *
 * @param {object} account
 * @param {number} [now]
 * @returns {boolean} true = 本轮跳过该账号
 */
export function shouldBackOffRefreshRetry(account, now = Date.now()) {
  if (account?.lastRefreshError?.code !== "credential_invalid") return false;
  const at = Date.parse(String(account.lastRefreshError.at || ""));
  if (!Number.isFinite(at)) return false;
  return now - at < CREDENTIAL_INVALID_BACKOFF_MS;
}

export function shouldThrottleAmazonQuickRefresh(account, now = Date.now()) {
  if (account?.provider !== "amazonquick") return false;
  const expiresAt = Date.parse(account?.oauth?.expiresAt || "");
  if (!Number.isFinite(expiresAt)) return false;
  return expiresAt - now > AMAZONQUICK_REFRESH_LEAD_MS;
}

/**
 * 按参考实现的「续期提前量」节流：距**真正会先死的凭据**到期还早 → 本轮跳过。
 *
 * | 渠道 | 寿命 | 参考提前量 |
 * |---|---|---|
 * | antigravity | Google access ~1h（expires_in 通常 3599） | 15 分钟（credentials.rs::REFRESH_SKEW_MS = 900s） |
 * | officeace | 控制面 AK/SK/STS 实测 ~2h（一次性 rt 轮换） | 30 分钟（credentials.rs::EXPIRY_MARGIN_MS） |
 * | kimicode / kimiwork | access token 实测 ~0.3h（15~20 分钟，JWT exp） | 5 分钟 |
 *
 * Kimi 系的提前量只有 5 分钟，不是按比例取的 25%：它们的 token 寿命本来就只有
 * 十几分钟，按寿命比例取会永远落在提前量里（等于不节流），一天仍会续上百次；
 * 5 分钟与请求路径的临期判据（selection.js::isTokenExpiring 的 < 5 分钟）对齐，
 * 意思是「维护任务只在请求路径也要动手的那一刻才续」，两边不会互相打架。
 *
 * 为什么必须单独节流：维护窗口 24h 对 1~2h 寿命的渠道**每一轮都成立**，
 * 不节流就是每 10 分钟刷一次（一天 144 次上游调用）；OfficeAce 的 refresh
 * token 还是一次性轮换，高频轮换放大「轮换丢窗口」与上游风控。
 *
 * 到期时刻取 `effectiveExpiryMs` 与 `effectiveTokenExpiryMs` 的更早者：
 * officeace 的 `oauth.expiresAt` 是网关 Basic 的 365 天，真正先死的是
 * `meta.expiresAt` 控制面临时凭据；Kimicode / KimiWork 库里记的到期可能比
 * JWT exp 晚得多（KimiWork 曾写死 24h，实测只有 0.3h），只看到期会得出
 * 「还剩一天」的假象，节流永不触发。
 *
 * 边界：缺到期信息（NaN）→ 不节流（交给外层窗口判断）；已过期 / 恰在提前量内
 * → 不节流（该刷）；`credential_invalid` 由调用点放行（不在这里拦）。
 *
 * @returns {boolean} true = 距到期还早，本轮不要刷
 */
const REFRESH_LEAD_MS = {
  antigravity: 15 * 60_000,
  officeace: 30 * 60_000,
  codearts: 30 * 60_000,
  // Kimi 系 token 寿命只有十几分钟（线上实测 life=0.3h），提前量不能按比例取
  // 25%，与请求路径的临期判据（< 5 分钟）对齐。
  kimicode: 5 * 60_000,
  kimiwork: 5 * 60_000,
  // QwenWork：refresh_token 仅在 access_token 仍有效期内可换票，过期太久服务端直接作废，提前 24h 续期。
  qwenwork: 24 * 60 * 60_000,
  // MiniMax：access_token 寿命 12 小时，24 小时维护窗口下不节流会每 10 分钟强刷一次一次性 rt（~144 次/天）；
  // 提前 1 小时续期，既降到 ~2 次/天，又在到期前保留 6 轮（10 分钟/轮）重试机会。
  minimax: 60 * 60_000,
};

export function shouldThrottleRefreshLead(account, now = Date.now(), oauth = null) {
  const lead = REFRESH_LEAD_MS[account?.provider];
  if (!lead) return false;
  if (account?.status === "credential_invalid") return false;
  const source = oauth ?? account?.oauth;
  const expiry = earliestExpiry(effectiveExpiryMs(account, source), effectiveTokenExpiryMs(account, source));
  if (!Number.isFinite(expiry)) return false;
  return expiry - now > lead;
}

/**
 * 该账号「真正决定能否干活」的到期时刻（毫秒），拿不到就 NaN。
 *
 * ── 为什么不能一律用 oauth.expiresAt ───────────────────────
 * 有些渠道有**两层凭据**，寿命差着两个数量级：
 *   · OfficeAce：`oauth.accessToken`（网关 Basic，chat 用）落盘时写了 365 天，
 *     但真正会先死的是 `meta.expiresAt`（控制面临时 AK/SK/STS，实测 ~2 小时）。
 * 只用 oauth.expiresAt 判断，账号会在「还剩 364 天」的假象里**永不续期**，
 * 2 小时后余额/签到静默 401，面板看起来像「上游未提供余额接口」。
 *
 * 取两者里**更早**的一个：谁先到期谁决定「这账号还能不能完整干活」。
 */
export function effectiveExpiryMs(account, oauth) {
  const times = [];
  const oauthExpiry = oauth?.expiresAt ? new Date(oauth.expiresAt).getTime() : NaN;
  if (Number.isFinite(oauthExpiry)) times.push(oauthExpiry);
  // 控制面短期凭据（OfficeAce）：meta.expiresAt 是它的真到期
  const controlExpiry = account?.meta?.expiresAt ? new Date(account.meta.expiresAt).getTime() : NaN;
  // 只有当账号确实带控制面材料时才参与判断（别让别的渠道误用同名 meta 字段）
  const hasControlPlane = Boolean(account?.meta?.dpopKeyPair) && Boolean(account?.meta?.accessKeyId);
  if (hasControlPlane && Number.isFinite(controlExpiry)) times.push(controlExpiry);
  // CodeArts：真实临时凭据到期也在 meta.codeartsCredential.expiresAt
  if (account?.provider === "codearts" && account?.meta?.codeartsCredential?.accessKeyId) {
    const caExpiry = account.meta.codeartsCredential.expiresAt
      ? new Date(account.meta.codeartsCredential.expiresAt).getTime()
      : NaN;
    if (Number.isFinite(caExpiry)) times.push(caExpiry);
  }
  if (!times.length) return NaN;
  return Math.min(...times);
}

/**
 * 该账号 access token 的「权威」到期时刻（毫秒）：库里的 oauth.expiresAt 与
 * 「accessToken 若是带数值 exp 的 JWT」的 exp 时刻，取**更早**的一个。
 * 两者都拿不到返回 NaN。
 *
 * ── 为什么需要它 ──────────────────────────────────────────────
 * 有些渠道库里记的 expiresAt 是渠道常量拍出来的，比 token 真实寿命长得多：
 *   · AutoClaw：真实寿命 24h（exp = iat + 24h），历史上落库是 28 天/7 天；
 *   · KimiWork：落库 24h，上游不给 expires_in，只剩 JWT exp 可信。
 * JWT 的 exp 是上游签发时写死的权威值，不可能被本地记错；两者取更早的那个，
 * 存量账号（库里 28 天、实际明天就过期）无需数据迁移即可被正确排进续期队列。
 *
 * 取更早而不是直接信任 JWT：某些渠道的 accessToken 不是 JWT（不透明串），
 * 也有渠道 expire 早于 JWT（控制面临时凭据），任一更早都意味着「干不了活了」。
 */
export function effectiveTokenExpiryMs(account, oauth) {
  const times = [];
  // oauth 优先（调用方通常已解密）；未传时退回 account.oauth —— 落盘形态里
  // expiresAt 是明文，accessToken 是密文（解不出 JWT，自然不参与）
  const source = oauth ?? account?.oauth ?? null;
  const oauthExpiry = source?.expiresAt ? new Date(source.expiresAt).getTime() : NaN;
  if (Number.isFinite(oauthExpiry)) times.push(oauthExpiry);
  const jwtExp = jwtExpSeconds(source?.accessToken);
  if (jwtExp > 0) times.push(jwtExp * 1000);
  if (!times.length) return NaN;
  return Math.min(...times);
}

/**
 * 多个到期时刻里取**更早**的有限值；全不是有限数时返回 NaN。
 * （维护任务的窗口判定与排队都用这个口径：谁先到期谁决定本轮优先级。）
 */
function earliestExpiry(...values) {
  const finite = values.filter((v) => Number.isFinite(v));
  return finite.length ? Math.min(...finite) : NaN;
}

/**
 * 「到期时间靠本地估算」的渠道 → 该渠道的估算寿命（毫秒）。
 *
 * ── 为什么需要这张表（审计 F4 / 批 R2 的 N3）────────────────────
 * 这些渠道上游**不返回任何到期时间**，登录时落库的 expiresAt 只是本仓拍出来的
 * 常量（Loomy 14 天、CatPaw 72 小时、其余 30 天）。线上实测：Loomy 的库里到期
 * 在 16~24 天前就过了，可 7 天内还有 68 次成功请求、最近一次成功就在几小时前
 * （按入库时间倒推会话已活了 ≥ 37 天）；CatPaw 同理（会话 ≥ 25 天）。也就是说
 * 估算值偏短，账号明明还在正常出请求，面板却把它算进「已过期 / 即将过期」。
 *
 * 处置（只在维护任务里做，**不碰请求热路径**）：这类账号如果有**最近的**成功
 * 上游调用，就把 expiresAt 顺延到「最近成功时刻 + 该渠道估算寿命」。寿命未知
 * 时只能沿用同一个估算常量 —— 至少口径与登录时一致，不会凭空造一个数。
 *
 * ★ 这张表同时是 `isEstimatedExpiryProvider` 的唯一来源（前端/面板接「估算」
 *   标注时必须调这个函数，不要另写一份名单）。
 */
const ESTIMATED_TOKEN_LIFETIME_MS = {
  loomy: 14 * 24 * 3600_000,
  catpaw: 72 * 3600_000,
  teleagent: 30 * 24 * 3600_000,
  dumate: 30 * 24 * 3600_000,
  "doubao-work": 30 * 24 * 3600_000,
  kuku: 30 * 24 * 3600_000,
  monkeycode: 30 * 24 * 3600_000,
  "monkeycode-intl": 30 * 24 * 3600_000,
  muse: 30 * 24 * 3600_000,
};

/**
 * 该渠道的到期时间是否只是本地估算（上游不给真实到期）。
 *
 * 纯函数、无副作用；是本模块 `ESTIMATED_TOKEN_LIFETIME_MS` 的唯一出口，
 * 页面美化批接「估算」标注时用这个，不要在前端另写渠道名单。
 */
export function isEstimatedExpiryProvider(providerId) {
  const id = migrateProviderId(String(providerId || ""));
  return Object.hasOwn(ESTIMATED_TOKEN_LIFETIME_MS, id);
}

/** 估算渠道的估算寿命（毫秒）；非估算渠道 / 未收录 → NaN。 */
export function estimatedTokenLifetimeMs(providerId) {
  const id = migrateProviderId(String(providerId || ""));
  const value = ESTIMATED_TOKEN_LIFETIME_MS[id];
  return Number.isFinite(value) ? value : NaN;
}

/**
 * 顺延的判据窗口：只有「估算到期已经进入最后 24 小时（或早已过去）」的账号才做，
 * 且必须有落在这个窗口内（或更晚）的成功调用。
 *
 * 作用是把「刚登录、估算还有十几天」的账号排除在外 —— 那种情况下顺延只是把
 * 同一个常量平移一次，纯属无意义写盘。
 */
const ESTIMATED_EXPIRY_SLIDE_WINDOW_MS = 24 * 3600_000;
/** 同一账号两次顺延之间的最小间隔（防每 10 分钟一轮都写盘）。 */
const ESTIMATED_EXPIRY_SLIDE_INTERVAL_MS = 6 * 3600_000;

/**
 * 计算某估算渠道账号「应当顺延到的到期时刻」（纯函数，便于测试）。
 *
 * 返回 `{ expiresAt, reason }` 表示应当顺延；`null` 表示不动。
 *
 * 判据（全部满足才顺延）：
 *   ① 渠道在估算名单里，且有已知估算寿命；
 *   ② 有可用的「最近一次成功调用」时刻（调用方从请求日志读出，见
 *      gateway/request-log.js::latestSuccessfulCallAt）；
 *   ③ 现有估算到期距现在不足 24 小时（含已过去 —— 线上正是这种）；
 *   ④ 成功调用发生在「现有到期 − 24h」之后（即它是这个临期窗口里的活证据，
 *      而不是几个月前的老记录）；
 *   ⑤ 距上次顺延已满 6 小时（`meta.estimatedExpirySlideAt`）；
 *   ⑥ 顺延后的到期**更晚**，且不早于现在（否则写盘没有意义）。
 *
 * @param {object} account
 * @param {{ now?: number, lastSuccessMs?: number }} [options]
 */
export function slideEstimatedExpiry(account, { now = Date.now(), lastSuccessMs = NaN } = {}) {
  if (!isEstimatedExpiryProvider(account?.provider)) return null;
  // 已判死的账号不顺延：判死是上游明确拒绝过的证据，不该被「历史上成功过」
  // 推翻（顺延只修展示用的到期时刻，不改凭据）。不加这一条时只靠「窗口内无成功
  // 调用」间接不触发，一旦窗口里恰好有成功记录就会给死账号续上假到期。
  if (account?.status === "credential_invalid") return null;
  const lifetime = estimatedTokenLifetimeMs(account?.provider);
  if (!Number.isFinite(lifetime) || lifetime <= 0) return null;
  const success = Number(lastSuccessMs);
  if (!Number.isFinite(success) || success <= 0) return null;
  const current = Date.parse(String(account?.oauth?.expiresAt || ""));
  if (!Number.isFinite(current)) return null;
  // ③ 只处理临期 / 已过期的账号
  if (current - now >= ESTIMATED_EXPIRY_SLIDE_WINDOW_MS) return null;
  // ④ 成功调用必须落在临期窗口内（或更晚）
  if (success < current - ESTIMATED_EXPIRY_SLIDE_WINDOW_MS) return null;
  // ⑤ 6 小时节流
  const lastSlide = Date.parse(String(account?.meta?.estimatedExpirySlideAt || ""));
  if (Number.isFinite(lastSlide) && now - lastSlide < ESTIMATED_EXPIRY_SLIDE_INTERVAL_MS) return null;
  const next = success + lifetime;
  // ⑥ 必须是「往后推」且仍是一个未来的到期
  if (next <= current || next <= now) return null;
  return { expiresAt: new Date(next).toISOString(), reason: "recent-success" };
}

/**
 * 该账号是否**值得花一次日志扫描**去查「最近成功调用」（审查 P2-2）。
 *
 * 顺序：估算渠道名单 → 24 小时窗口 → 6 小时节流 → 判死。四条全过才去读日志。
 *
 * ── 为什么必须先判再扫 ──────────────────────────────────────
 * 一次冷扫描要 ~600ms（几十个分片、几十万行 JSON.parse），而「估算到期还有十几天」
 * 的账号（刚登录的 muse / loomy）本来就不可能顺延 —— 先扫后判等于每轮为一个
 * 注定被丢弃的结果付一次全量解析。把纯判据前置后，稳态只剩真正临期的那几个账号。
 *
 * @param {object} account
 * @param {{ now?: number }} [options]
 * @returns {boolean} true = 需要读该账号的最近成功时刻
 */
export function needsSuccessLookupForSlide(account, { now = Date.now() } = {}) {
  if (!isEstimatedExpiryProvider(account?.provider)) return false;
  if (account?.status === "credential_invalid") return false;
  const lifetime = estimatedTokenLifetimeMs(account?.provider);
  if (!Number.isFinite(lifetime) || lifetime <= 0) return false;
  const current = Date.parse(String(account?.oauth?.expiresAt || ""));
  if (!Number.isFinite(current)) return false;
  // 离到期还远：顺延无从谈起（这一条就是省掉那 ~600ms 的地方）
  if (current - now >= ESTIMATED_EXPIRY_SLIDE_WINDOW_MS) return false;
  // 6 小时内刚顺延过：结果一定一样，不必再扫
  const lastSlide = Date.parse(String(account?.meta?.estimatedExpirySlideAt || ""));
  if (Number.isFinite(lastSlide) && now - lastSlide < ESTIMATED_EXPIRY_SLIDE_INTERVAL_MS) return false;
  return true;
}

/**
 * 短寿命 JWT 渠道（AutoClaw）的续期提前量节流：距真实到期超过 30 分钟 → 本轮跳过。
 *
 * ── 为什么必须单独节流 ──────────────────────────────────────
 * AutoClaw 的 access_token 真实寿命 24 小时，而维护窗口也是 24 小时 —— 用
 * effectiveTokenExpiryMs 判定后，账号在换取新 token 的那一刻就落在窗口内。
 * 不节流就是每 10 分钟刷一次，一天 140+ 次 refresh_token 轮换，每条链路都
 * 在放大上游风控对账号的怀疑。照 Amazon Quick（refresh_lead=600s）同一口径，
 * 改成「距到期不足 30 分钟才刷」，一天最多约 2 次。
 *
 * ── 边界 ────────────────────────────────────────────────────
 * 已过期（remaining <= 0）或剩余不足 30 分钟 → false（要刷）；
 * 缺到期信息（NaN）→ false（交给外层窗口判断，不在此拦截）；
 * 已标记 credential_invalid 的账号由调用点放行（不在本函数里）。
 *
 * 返回 true = 还没到提前量，本轮不要刷。
 *
 * ── 第三个参数 ────────────────────────────────────────────────
 * `oauth` 传**解密后**的 openOAuth() 结果（维护任务手里就有）。account.oauth
 * 落盘形态是密文，直接拿它解 JWT 永远解不出来。不传时退回 account.oauth：
 * 只对调用方已解密/明文构造的账号有意义（测试与手工导入场景）。
 */
const SHORT_LIVED_TOKEN_REFRESH_LEAD_MS = 30 * 60_000;
const SHORT_LIVED_TOKEN_PROVIDERS = new Set(["autoclaw-cn", "autoclaw-global"]);

export function shouldThrottleShortLivedTokenRefresh(account, now = Date.now(), oauth = null) {
  if (!SHORT_LIVED_TOKEN_PROVIDERS.has(account?.provider)) return false;
  // 已标记失效的账号要走「重试续期」这条道，不能被提前量拦下（否则永久停在红线）
  if (account?.status === "credential_invalid") return false;
  const expiry = effectiveTokenExpiryMs(account, oauth ?? account?.oauth);
  if (!Number.isFinite(expiry)) return false;
  return expiry - now > SHORT_LIVED_TOKEN_REFRESH_LEAD_MS;
}

/**
 * 小浣熊：**按上次续期时刻**节流，两次续期至少隔 30 分钟；上一次续期拿回来的
 * access token 与旧的一样（上游没延长）时隔 60 分钟。
 *
 * ── 为什么必须节流（2026-11 线上实锤）────────────────────────
 * 小浣熊 access token 寿命 720 小时，而维护窗口是 24 小时 —— 只要库里记的
 * 到期时刻在 24 小时内，**每一轮（10 分钟）都会命中**。旧实现又把寿命恒记成
 * 1 小时（上游不给 expires_in），于是每轮都拿 refresh token 去换一次；上游
 * 一旦对 refresh_token 做一次性轮换，这等于每 10 分钟轮换一次（风控 + 丢窗口）。
 * 目的就是在「到期前 24 小时」这段窗口里把续期压到 30/60 分钟一次。
 *
 * ── 判据用 oauth.obtainedAt，不是 expiresAt ────────────────────
 * `obtainedAt` 由 sealOAuth 在**每次成功落盘**时刷新，正好是「上次续期/登录」
 * 的时刻；`expiresAt` 是 token 自己的到期（JWT exp 减余量），拿它算间隔会得
 * 到「离到期还有多久」，不是「上次什么时候刷的」。
 *
 * 60 分钟档的判据是上次续期返回的 `metaPatch.xiaohuanxiongRefreshUnchanged`
 * （refreshXiaohuanxiong 在拿到旧 token 时写入）：上游回同一枚 token 说明
 * 它没有真正延长，下一发多半也一样，拉长间隔省一次轮换。
 *
 * 边界：没有 obtainedAt（手工构造 / 老数据）→ 不节流（交给窗口判断）；
 * 已标记 credential_invalid → 不节流（要能重试）；凭据已经过期 → 不节流
 * （过期账号每轮必须重新尝试，否则 401 后永远恢复不了）。
 */
const XIAOHUANXIONG_REFRESH_MIN_INTERVAL_MS = 30 * 60_000;
const XIAOHUANXIONG_REFRESH_UNCHANGED_INTERVAL_MS = 60 * 60_000;

export function shouldThrottleXiaohuanxiongRefresh(account, now = Date.now(), oauth = null) {
  if (account?.provider !== "xiaohuanxiong") return false;
  if (account?.status === "credential_invalid") return false;
  const expiry = effectiveTokenExpiryMs(account, oauth ?? account?.oauth);
  if (Number.isFinite(expiry) && expiry <= now) return false;
  const obtainedAt = Date.parse(account?.oauth?.obtainedAt || "");
  if (!Number.isFinite(obtainedAt)) return false;
  const interval = account?.meta?.xiaohuanxiongRefreshUnchanged === true
    ? XIAOHUANXIONG_REFRESH_UNCHANGED_INTERVAL_MS
    : XIAOHUANXIONG_REFRESH_MIN_INTERVAL_MS;
  return now - obtainedAt < interval;
}

/**
 * 单轮最多尝试的账号数：避免一次维护把上游打爆。
 *
 * 说明：这是**每轮的截断**，不是总量限制。被截掉的账号下一轮（10 分钟后）继续，
 * 且过期最近的排在前面（见下方排序），所以最紧急的账号永远优先被处理。
 */
const MAX_PER_RUN = 40;
/**
 * 每轮最多重试多少个「上次续期失败」的账号。
 *
 * 上限存在的意义是**配额隔离**：失败账号可以优先重试，但不能无限制地
 * 占用名额，否则账号多时正常账号会被挤出本轮、迟迟等不到续期。
 * 取 MAX_PER_RUN 的一半，留一半给正常账号。
 */
const MAX_RETRY_PER_RUN = 20;
let running = null;
let lastRunAt = 0;

export async function refreshExpiringAccounts({ windowMs = DEFAULT_WINDOW_MS } = {}) {
  if (running) return running;
  running = (async () => {
    const accounts = await readAccounts();
    const now = Date.now();
    const results = [];
    let updated = 0;

    // ── 存量 Accio 账号设备号回填（2026-11-25）────────────────────
    // 参考 refresh.rs:85-96：load_locked 在首次使用前 `ensure_device(false)` 派生
    // `desktop-<md5(userId 或 accessToken)>` 并**写回账号**。生产库里的存量
    // Accio 账号既无 userId 也无 utdid；若只在请求时派生，小时级的 accessToken
    // 每次续期都会换出新 utdid —— 风控看到的是同一账号不停换设备。
    //
    // 这里每轮开头对「启用中、utdid 不合法」的 Accio 账号做一次幂等回填：
    // 已有合法值直接跳过（不覆盖）；派生后与续期共用同一份 patches，落盘仍走
    // commitAccountPatches（锁内重读、只合 metaPatch 键），不整份回写旧快照。
    // 不在续期队列里的账号也扫（这层循环在排队筛选之外）。
    const accioDevicePatches = new Map(); // 账号 id → 派生出的 utdid
    if (accounts.some((account) => account.provider === "accio" || account.provider === "accio-cn")) {
      const { accioDeviceId, accioHeaderSafe } = await import("../../gateway/accio.js");
      for (const account of accounts) {
        if (account.provider !== "accio" && account.provider !== "accio-cn") continue;
        // 停用账号不碰：用户明确停掉的东西不替他改数据
        if (account.enabled === false) continue;
        // 已有合法 utdid：幂等，不再改写（第二轮不会产生新 patch）
        if (accioHeaderSafe(account.meta?.utdid)) continue;
        const oauth = openOAuth(keyringKey(), account.oauth);
        const seed = account.meta?.userId || oauth.accessToken || "";
        // 两样都拿不到（keyring 解不开且无 userId）时不写：md5("") 对所有账号
        // 是同一个值，写进去反而制造「多账号同一设备」的假象；下一轮能读到时再回填。
        if (!seed) continue;
        accioDevicePatches.set(account.id, accioDeviceId(account.meta || {}, seed));
        // 让本轮后续对 account.meta 的使用（续期成功分支的 metaPatch）也带上它
        account.meta = { ...(account.meta || {}), utdid: accioDevicePatches.get(account.id) };
      }
    }

    // ── 本地估算到期的顺延（N3）─────────────────────────────────
    // 这些渠道上游不给到期时间，库里的 expiresAt 只是常量估算；估算偏短时，
    // 明明还在正常出请求的账号会被算进「已过期」。凡「估算已进最后 24 小时 /
    // 早已过去」且**这段时间里确有成功上游调用**的，把到期顺延到
    // 「最近成功时刻 + 估算寿命」。每账号 6 小时最多一次（防止每轮写盘）。
    //
    // 只在维护任务里做，**不在请求路径新增写库**；成功时刻取请求日志
    // （gateway/request-log.js::latestSuccessfulCallAt，按 accountId + 2xx 判定，
    // 是唯一按账号逐次记录「上游是否成功」的可靠来源）。
    const estimatedExpiryPatches = new Map(); // 账号 id → { expiresAt, meta }
    // ── 顺序很重要（审查 P2-2）─────────────────────────────
    // 名单 → 24 小时窗口 → 6 小时节流 → **最后**才读请求日志。一次冷扫描约
    // 600ms（几十个分片逐行 JSON.parse），“估算到期还有十几天”的账号根本不可能
    // 顺延，先扫后判等于每轮为一个必然被丢弃的结果付一次全量解析。
    const slideCandidates = accounts.filter(
      (account) => account.enabled !== false && needsSuccessLookupForSlide(account, { now })
    );
    if (slideCandidates.length > 0) {
      const { latestSuccessfulCallAt } = await import("../../gateway/request-log.js");
      for (const account of slideCandidates) {
        try {
          const latest = await latestSuccessfulCallAt(account.id);
          if (!latest) continue;
          const slide = slideEstimatedExpiry(account, { now, lastSuccessMs: latest.atMs });
          if (!slide) continue;
          estimatedExpiryPatches.set(account.id, {
            expiresAt: slide.expiresAt,
            meta: { estimatedExpirySlideAt: new Date(now).toISOString() },
          });
          // 让本轮其它判断（窗口/排序）也看到新值，避免同一账号既被顺延又被排进续期
          account.oauth = { ...(account.oauth || {}), expiresAt: slide.expiresAt };
          account.meta = { ...(account.meta || {}), estimatedExpirySlideAt: new Date(now).toISOString() };
          logInfo(
            "oauth",
            `账号到期时间按最近成功调用顺延：${account.provider}（${account.id.slice(0, 12)}）→ ${slide.expiresAt}`
          );
        } catch (err) {
          logWarn("oauth", `估算到期顺延失败（不影响本轮续期）：${account.provider}（${err?.message || err}）`);
        }
      }
    }

    // 先筛出需要续期的账号，再按「过期最近」排序后截断。
    //
    // 为什么排序：账号少时无所谓，但账号多到超过 MAX_PER_RUN 时，按文件顺序截断
    // 会导致排在后面的账号**永远轮不到**（每轮都从头的 40 个开始）。按 expiresAt
    // 升序排列，最接近过期的先续，即使被截断也是「把最不紧急的留到下一轮」。
    const pending = [];
    for (const account of accounts) {
      const oauth = openOAuth(keyringKey(), account.oauth);
      // 密码重登型渠道（Loomy）没有 refresh_token，但依然能续签：
      // 用 meta 里加密保存的手机号+密码重新登录换新 session。
      // 此前这里直接按 refreshToken 为空跳过，这类账号 14 天到期后永久失效，
      // 永远等不到自动续期（用户反馈的「loomy 不能自动续签」即此）。
      const canRelogin = isReloginRenewableMeta(account.provider, account.meta);
      if (!oauth.refreshToken && !canRelogin) continue;
      // 上游已明确答复「需重新授权」的账号 6 小时内不再重试：重试不会成功，
      // 只会拿已消费的 refresh_token 反复打上游（见 shouldBackOffRefreshRetry）。
      if (shouldBackOffRefreshRetry(account, now)) continue;
      const invalid = account.status === "credential_invalid";
      // ── 三个渠道各自的节流口径（都在「24 小时窗口」之内再收窄一次）──
      // · museweb：12 小时派生凭据，成功后 12 小时内不重复刷（看 obtainedAt）
      // · amazonquick：1 小时 access_token，距到期不足 600s 才刷（看 expiresAt）
      // · autoclaw：24 小时 JWT，距**真实**到期不足 30 分钟才刷（看 effectiveTokenExpiryMs）
      // 共同原因：窗口 24h 远大于 token 寿命，不节流就会每 10 分钟刷一次，
      // 把上游打成限流 / 把 refresh_token 轮换到风控阈值。
      if (!invalid && shouldThrottleMuseWebRefresh(account, now)) continue;
      if (!invalid && shouldThrottleAmazonQuickRefresh(account, now)) continue;
      if (!invalid && shouldThrottleShortLivedTokenRefresh(account, now, oauth)) continue;
      // 小浣熊：寿命 720h 但窗口 24h，不节流就是每轮轮换一次 refresh token。
      // 判据是「距上次成功续期多久」，与上面三家按 expiresAt 判提前量的写法不同
      // （见 shouldThrottleXiaohuanxiongRefresh 的注释）。
      if (!invalid && shouldThrottleXiaohuanxiongRefresh(account, now, oauth)) continue;
      // Antigravity（access ~1h，参考提前量 15 分钟）/ OfficeAce 控制面
      // （~2h，参考提前量 30 分钟）：窗口 24h 对它们每轮都成立，没有提前量
      // 就是一天 144 次上游调用（OfficeAce 的 rt 还是一次性轮换）。
      if (!invalid && shouldThrottleRefreshLead(account, now, oauth)) continue;
      // 用「真正会先死的那个凭据」的到期时刻排队与判定窗口：OfficeAce 的
      // oauth 写了 365 天，但控制面临时凭据 ~2 小时就没了 —— 只看 oauth 会
      // 永不续期（见 effectiveExpiryMs 注释）。AutoClaw 则反过来：库里记的
      // 28 天是渠道常量，JWT 的 exp 才是权威（24h）——两者取更早。
      const expiresAt = earliestExpiry(effectiveExpiryMs(account, oauth), effectiveTokenExpiryMs(account, oauth));
      if (!invalid && (!Number.isFinite(expiresAt) || expiresAt - now > windowMs)) continue;
      pending.push({
        account,
        refreshToken: oauth.refreshToken || null,
        // accessToken 也要带上：CodeArts/orcaterm 的续期材料就在它里面
        // （refreshMeta 会把它拼进 meta），不带就只能拿旧副本刷。
        accessToken: oauth.accessToken || "",
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
        invalid,
      });
    }
    pending.sort((a, b) => a.expiresAt - b.expiresAt);
    // ── 上次失败的账号优先重试，但限额防止饿死正常账号 ────────────
    // 维护每 10 分钟一轮、每轮最多 MAX_PER_RUN(40) 个。
    //
    // 问题：账号数超过上限时，如果只是把失败账号排到前面，它们会
    // 长期占住名额，把后面本来能成功的账号挤出本轮 —— 表现为
    // 「某些号永远不自动续签，只能手动点一下」。
    //
    // 修法：失败账号给**独立配额**（最多 MAX_RETRY_PER_RUN 个），
    // 剩下的名额留给正常账号。这样：
    //   · 失败账号每轮都会被再试（不会被遗忘）
    //   · 正常账号不会被失败账号饿死（配额隔离）
    const retryCandidates = pending.filter((p) => p.account?.lastRefreshError);
    const retryIds = new Set(retryCandidates.map((p) => p.account.id));
    const freshCandidates = pending.filter((p) => !retryIds.has(p.account.id));
    const retryCapped = retryCandidates.slice(0, MAX_RETRY_PER_RUN);
    const freshQuota = Math.max(0, MAX_PER_RUN - retryCapped.length);
    const capped = [...retryCapped, ...freshCandidates.slice(0, freshQuota)];
    const skipped = pending.length - capped.length;
    // 本轮还需在轮末落盘的补丁（按账号 id）：失败记录 / 落盘失败的续期成功补丁 /
    // Accio utdid 回填。**续期成功的补丁不进这里**——它在下面对每个账号成功时
    // 立即落盘，进程重启也不会丢已轮换的 refresh_token。
    const patches = new Map();

    for (const { account, refreshToken, accessToken } of capped) {
      try {
        const refreshed = await doRefresh(
          account.provider,
          refreshToken,
          undefined,
          refreshMeta(account, accessToken)
        );
        if (refreshed) {
          // oauth 与 metaPatch 一起落；只写 oauth 会让 CodeArts 的 meta 副本
          // 停在已消费的 refresh token 上 → 下一轮 STS5.1806。
          applyRefreshResult(account, refreshed);
          account.status = "valid";
          // 续期成功后清掉上一次的失败痕迹，否则卡片会一直挂着旧错误
          if (account.lastRefreshError) delete account.lastRefreshError;
          updated += 1;
          results.push({ id: account.id, provider: account.provider, ok: true });
          // ── 成功即落盘 ────────────────────────────────────────
          // 补丁只带**本次续期返回的 metaPatch 键**，不带轮初的整份 meta：
          // 否则合并回去时会把循环期间别的写入（quotaExpiry / cooldownUntil /
          // 任务时间戳）覆盖成旧值。
          const patch = {
            oauth: account.oauth,
            ...(refreshed.metaPatch && typeof refreshed.metaPatch === "object"
              ? { metaPatch: refreshed.metaPatch }
              : {}),
            status: "valid",
            clearRefreshError: true,
          };
          try {
            await commitAccountPatches(new Map([[account.id, patch]]));
          } catch (err) {
            // 落盘失败不静默：本轮续期已在上游轮换掉旧 refresh_token，丢了就是
            // 账号被判死。记下来，轮末再试一次。
            logWarn("oauth", `账号续期落盘失败，留待轮末重试：${account.provider}（${err?.message || err}）`);
            patches.set(account.id, patch);
          }
        } else {
          const reason = describeRefreshRejection(account.provider);
          account.lastRefreshError = { at: new Date().toISOString(), message: reason };
          patches.set(account.id, { lastRefreshError: account.lastRefreshError });
          results.push({
            id: account.id,
            provider: account.provider,
            ok: false,
            error: reason,
          });
          logWarn("oauth", `${account.provider} 续期被上游拒绝：${reason}（账号 ${account.id}）`);
        }
      } catch (err) {
        const message = err.message || String(err);
        account.lastRefreshError = {
          at: new Date().toISOString(),
          message,
          // 错误码要留证：credential_invalid 的账号据此走 6 小时退避，
          // 不然「上游已明确说需重新授权」和「这次只是网络抖动」无法区分。
          ...(err?.code ? { code: err.code } : {}),
        };
        patches.set(account.id, { lastRefreshError: account.lastRefreshError });
        results.push({
          id: account.id,
          provider: account.provider,
          ok: false,
          error: message,
        });
        logWarn("oauth", `账号自动续期失败：${account.provider}（${message}）`);
      }
    }

    // 设备号回填并入同一份 patches：**在续期循环之后**合并，避免被循环里
    // 「lastRefreshError only」这类不含 meta 的 patch 覆盖掉。只带 utdid 一个
    // 键（落盘前会重读账号库，整份写回旧 meta 会冲掉并发写入的其它字段）。
    for (const [id, utdid] of accioDevicePatches) {
      const prev = patches.get(id);
      patches.set(id, { ...(prev || {}), metaPatch: { ...(prev?.metaPatch || {}), utdid } });
    }

    // 估算到期的顺延并入 patches（**在续期循环之后**）：只带到期时刻与节流戳，
    // 不整份回写 oauth —— 落盘前锁内重读账号库，`oauthExpiresAt` 只改最新记录的
    // 那一个字段，并发轮换出来的 token 不会被旧快照覆盖。
    for (const [id, slide] of estimatedExpiryPatches) {
      const prev = patches.get(id);
      // 本轮真的续期成功就不再顺延（新到期本来就来自上游/新寿命，更权威）
      if (prev?.oauth) continue;
      patches.set(id, {
        ...(prev || {}),
        oauthExpiresAt: slide.expiresAt,
        metaPatch: { ...(prev?.metaPatch || {}), ...slide.meta },
      });
    }

    // 失败的账号也要落盘：lastRefreshError 不写进去，面板与下一次维护都看不到
    // 「上一次为什么没续上」，排查时只能靠猜。
    if (patches.size > 0) {
      // 轮末 flush 只含「失败记录 / 刚才落盘失败的续期成功 / utdid 回填」。
      // 整段在锁内重读再合并：循环期间请求路径的 401 强刷（applyRefreshedToken）
      // 或手动任务都可能已写过 accounts.json，锁外整体回写会把它们冲掉。
      await commitAccountPatches(patches);
    }
    if (updated > 0) {
      logInfo("oauth", `账号自动续期完成：${updated} 个（本轮处理 ${capped.length} 个${skipped > 0 ? `，跳过 ${skipped} 个留待下轮` : ""}）`);
    }
    // 没有任何账号需要续期时也留一行痕迹：否则日志里「7 天没有续期记录」
    // 与「续期根本没被调度」无法区分（真实排查时踩过）。
    else if (pending.length === 0) {
      logInfo("oauth", `账号自动续期：本轮无需续期（窗口 ${Math.round(windowMs / 3600_000)} 小时内有 ${accounts.length} 个账号，均未临期）`);
    }
    if (skipped > 0) {
      // 被截断要留痕：否则「还有 20 个账号没续」在面板上完全看不出来，
      // 用户只会看到部分账号莫名其妙仍是过期状态。
      logWarn("oauth", `账号自动续期本轮达到上限（${MAX_PER_RUN}），还有 ${skipped} 个待下一轮处理`);
    }
    lastRunAt = Date.now();
    return {
      checked: results.length,
      updated,
      pending: pending.length,
      skipped,
      results,
      checkedAt: new Date().toISOString(),
    };
  })();

  try {
    return await running;
  } finally {
    running = null;
  }
}

export function accountMaintenanceStatus() {
  return { lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null };
}

/**
 * 上游拒绝刷新时给人看的原因。
 *
 * `doRefresh` 用 null 表示「上游没给新 token」，但 null 本身不含任何信息：
 * 可能是 refresh_token 被吊销、可能是上游 5xx、也可能是响应体形状变了。
 * 面板上显示一句「上游拒绝刷新」等于没说，至少要把「该重新登录了」这个
 * 可行动结论讲清楚。
 */
function describeRefreshRejection(providerId) {
  const hint = "上游未返回新 token";
  if (providerId === "loomy") {
    return `${hint}：保存的账号/密码可能已失效，请重新登录 Loomy`;
  }
  return `${hint}：refresh_token 可能已过期或被吊销，请重新登录该渠道`;
}

let timer = null;
let kick = null;

export function startAccountMaintenance({ intervalMs = 10 * 60_000, initialDelayMs = 5_000 } = {}) {
  if (timer) return timer;
  const run = () => {
    refreshExpiringAccounts().catch((err) => {
      logWarn("oauth", `账号维护失败：${err.message || err}`);
    });
  };
  timer = setInterval(run, intervalMs);
  timer.unref?.();
  kick = setTimeout(run, initialDelayMs);
  kick.unref?.();
  return timer;
}
