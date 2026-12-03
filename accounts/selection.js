import { openOAuth } from "./store.js";
import { getProvider } from "./providers.js";
import { jwtExpSeconds } from "../util/token.js";

/**
 * serve 时账号选择（设计 §2 accounts/selection.js）：
 * 按 provider 过滤 enabled 账号；单账号直取；多账号顺序轮转（内存游标）；全部失效 → null。
 * token 临期/过期判定：expiresAt ±60s 误差；临期 <5min 返回 { needsRefresh: true }。
 */

const cursors = new Map();

/**
 * 清空轮转游标。**仅供测试**使用。
 *
 * 游标是模块级状态：同一个进程里前面几次选号会推进它，
 * 于是「下一次应该选到谁」的断言依赖用例执行顺序 ——
 * 单独跑一条用例时结果就不一样（真实踩过：单跑必失败、整文件跑才过）。
 * 测试在 beforeEach 里调用它，才能断言确定的选号结果。
 */
export function __resetSelectionCursors() {
  cursors.clear();
}

function normalizeProviderIds(providerId) {
  if (providerId == null) return null;
  return Array.isArray(providerId) ? providerId : [providerId];
}

export function listEnabledAccounts(accounts, providerId = null) {
  const providers = normalizeProviderIds(providerId);
  return accounts.filter(
    (a) =>
      a.enabled !== false &&
      a.status !== "credential_invalid" &&
      (!providers || providers.includes(a.provider))
  );
}

export function isTokenExpired(oauth) {
  if (!oauth?.expiresAt) return false;
  const t = new Date(oauth.expiresAt).getTime();
  if (!Number.isFinite(t)) return false;
  return Date.now() >= t - 60_000; // ±60s 误差
}

export function isTokenExpiring(oauth) {
  if (!oauth?.expiresAt) return false;
  const t = new Date(oauth.expiresAt).getTime();
  if (!Number.isFinite(t)) return false;
  return t - Date.now() < 5 * 60_000 && t - Date.now() > -60_000;
}

/**
 * 请求路径「临期该先续期」判定（needsRefresh 的实现）。
 *
 * ── 为什么 Kimi 系还要看 JWT exp（批 R2 的 N1 第 3 条）──────────
 * 这两个渠道的 access token 是**十几分钟寿命的 JWT**，而存量账号库里的
 * expiresAt 是历史版本按 24 小时写死的（线上 `kimiwork 1196f4` 的
 * stored 比 jwt 晚 23.8 小时）。只看库里那个值，token 只剩 3 分钟时仍显示
 * 「还有一天」，请求会带着一枚快死的 token 出去；维护任务这边的提前量节流
 * 又可能刚好跳过它 —— 两边都不动手，第一次请求必然 401。
 *
 * 所以对 Kimi 系额外认 **JWT 自带的 exp**，判据与库里那条对齐（< 5 分钟）。
 * 只对这两个渠道生效：其它渠道的 access token 不是 JWT，或库里值本来就可信，
 * 不做这层兜底以免改变既有行为。
 */
const JWT_EXPIRY_WATCH_PROVIDERS = new Set(["kimicode", "kimiwork"]);
const EXPIRING_WINDOW_MS = 5 * 60_000;

function needsRefreshFor(account, oauth) {
  if (isTokenExpiring(oauth) || isTokenExpired(oauth)) return true;
  if (!JWT_EXPIRY_WATCH_PROVIDERS.has(account?.provider)) return false;
  const exp = jwtExpSeconds(oauth?.accessToken);
  if (!exp) return false;
  return exp * 1000 - Date.now() < EXPIRING_WINDOW_MS;
}

const DAILY_QUOTA_NAME_RE = /今日|每日|当天|日结|daily/i;
const MONTHLY_QUOTA_NAME_RE = /每月|月度|月限额|monthly/i;

/**
 * 「限时积分」也是日结额度（小浣熊：每天发 300、7 天后过期，手上最多叠 7 个包）。
 *
 * 它必须在排序里按 **日额度** 处理，否则：
 *   · 账号的限时包用完、只剩永久奖励积分时，`quotaPriority` 会挑到
 *     「奖励积分 = permanent、rank 1」，账号看起来仍然健康；
 *   · 结果就是**永远不切号、继续烧永久积分**（用户实测反馈）。
 * quota-service 在限额行上已经标 `kind: "daily"`，这里再兜一层名字匹配，
 * 兼容旧落盘的 quotaExpiry（只有 name、没有 kind）。
 */
const LIMITED_QUOTA_NAME_RE = /限时/;

/**
 * 会按周期自动补回的窗口名（Daily / Weekly / Monthly / Rolling / 周限额…）。
 * 这些桶的到期时间是「下一次刷新」，不是「额度即将作废」，不参与紧急度比较。
 */
const REFILL_WINDOW_NAME_RE = /daily|weekly|monthly|rolling|今日|每日|当天|日结|每天|每周|每周限额|周限额|月限额|每月|月度/i;

function isDailyQuotaCandidate(candidate) {
  return candidate?.daily === true
    || candidate?.kind === "daily"
    || DAILY_QUOTA_NAME_RE.test(candidate?.name || "")
    || LIMITED_QUOTA_NAME_RE.test(candidate?.name || "");
}

function isMonthlyQuotaCandidate(candidate) {
  return candidate?.kind === "monthly" || MONTHLY_QUOTA_NAME_RE.test(candidate?.name || "");
}

/**
 * 「会自己补回来的窗口」不是用完就没了的那部分额度。
 *
 * 只对**积分制**渠道生效：CodeBuddy 的 Daily/Weekly/Monthly 补量包、OpenCode 的
 * Rolling 窗口到点自动刷回，紧急度按它们排没意义（Monthly 到期时间是账单日，
 * 不是「这笔额度要白扔」）。真正该优先烧的是 Bonus Pack / 限时包 / 今日额度
 * 这类**过期不补**的桶。
 *
 * 进度条额度制渠道不走这条路：它们的节奏窗口由 quota-service 的
 * pickPaceCandidate 决定（有周看周、没周看月），见 quotaPriority。
 *
 * 优先信 quota-service 从上游判出来的 `refill` 标记（见 accounts/usage.js 的 isRefill）；
 * 老落盘的元数据没有这个字段，才退回按名字与 kind 推断。
 */
function isRefillingWindow(candidate) {
  if (!candidate) return false;
  if (candidate.refill === true) return true;
  if (candidate.refill === false) return false;
  if (isMonthlyQuotaCandidate(candidate)) return true;
  if (isDailyQuotaCandidate(candidate)) return true;
  return REFILL_WINDOW_NAME_RE.test(String(candidate.name || ""));
}

export function hasUsableDailyQuota(account, now = Date.now()) {
  const candidates = account?.meta?.quotaExpiry?.candidates;
  if (!Array.isArray(candidates)) return false;
  return candidates.some((candidate) => {
    if (!isDailyQuotaCandidate(candidate) || candidate?.state !== "time_limited") return false;
    const at = Date.parse(candidate?.expiresAt);
    return Number.isFinite(at) && at > now && Number(candidate?.remaining) > 0;
  });
}

function quotaCandidatePriority(candidate) {
  const at = Date.parse(candidate?.expiresAt);
  const remaining = candidate?.remaining == null ? null : Number(candidate.remaining);
  const hasRemaining = remaining == null || !Number.isFinite(remaining) || remaining > 0;
  if (candidate?.state === "time_limited") {
    if (!Number.isFinite(at) || at <= Date.now()) return { rank: 3, at: Number.isFinite(at) ? at : Number.POSITIVE_INFINITY };
    if (!hasRemaining) return { rank: 3, at };
    if (remaining == null) return { rank: 1, at };
    return { rank: isDailyQuotaCandidate(candidate) ? -1 : 0, at };
  }
  if (candidate?.state === "permanent") {
    if (remaining == null || !Number.isFinite(remaining)) return { rank: 2, at: Number.POSITIVE_INFINITY };
    return { rank: remaining > 0 ? 1 : 3, at: Number.POSITIVE_INFINITY };
  }
  if (candidate?.state === "expired") return { rank: 3, at: Number.isFinite(at) ? at : Number.POSITIVE_INFINITY };
  return { rank: 2, at: Number.POSITIVE_INFINITY };
}

/**
 * 该渠道是否声明了「月度闸门不适用」（渠道常量上的 monthlyGateExempt）。
 *
 * 语义：本渠道的月度包是**补量包**（到点刷满），耗尽之后还有别的可烧存量
 * （如 Bonus Pack）时不能因此把整个账号判成垫底。判据只认渠道声明，
 * 未声明的渠道（缺省）照旧走闸门 —— 行为一字不变。
 */
function isMonthlyGateExempt(account) {
  return getProvider(account?.provider)?.monthlyGateExempt === true;
}

/**
 * 该渠道是否声明了「套餐窗口用满后还有积分余额可烧」（渠道常量上的
 * quotaBalanceOutlivesWindow）。
 *
 * 语义：MiniMax 官方客户端在套餐窗口耗尽后会**回退到积分**（积分回退），
 * 所以节奏窗口 remaining<=0 不等于账号不可用 —— 只要还有非百分比的数值桶
 * （积分）可用就不判死，是否真的还能用交给上游裁决。
 *
 * ★ 只认渠道声明，不认数据形状（2026-12-04 二修）：第一版按「存在任何
 *   percent:false 且 remaining>0 的数值桶」放宽，把 Ollama（USD 余额 + 周窗口）、
 *   CodeArts（对话 token 额度 + 套餐积分）、MuseWeb（Weekly + Extra Tokens）
 *   这些「窗口用满就是真死」的渠道也一起放行了 —— 行为回归。未声明的渠道
 *   （缺省）照旧按节奏窗口判死，行为一字不变。
 */
function isQuotaBalanceOutlivesWindow(account) {
  return getProvider(account?.provider)?.quotaBalanceOutlivesWindow === true;
}

function ollamaSessionWeeklyPriority(expiry) {
  const candidates = expiry?.candidates;
  if (!Array.isArray(candidates)) return null;
  const session = candidates.find((candidate) => candidate?.name === "Session");
  const weekly = candidates.find((candidate) => candidate?.name === "Weekly");
  if (!session || !weekly) return null;
  const now = Date.now();
  const usable = (candidate) => {
    const at = Date.parse(candidate?.expiresAt);
    if (candidate?.state !== "time_limited" || !Number.isFinite(at) || at <= now) return false;
    if (candidate?.remaining == null) return true;
    const remaining = Number(candidate.remaining);
    return Number.isFinite(remaining) && remaining > 0;
  };
  const weeklyAt = Date.parse(weekly.expiresAt);
  // 五小时额度是可用性闸门；通过后再按 Weekly 到期时间排序，而不是按五小时重置时间排序。
  if (usable(session) && usable(weekly)) return { rank: 0, at: weeklyAt };
  return { rank: 3, at: Number.isFinite(weeklyAt) ? weeklyAt : Number.POSITIVE_INFINITY };
}

function quotaPriority(account) {
  if (account?.provider === "ollama") {
    const combined = ollamaSessionWeeklyPriority(account.meta?.quotaExpiry);
    if (combined) return combined;
  }
  const expiry = account.meta?.quotaExpiry;
  if (Array.isArray(expiry?.candidates) && expiry.candidates.length) {
    const rows = expiry.candidates.map(quotaCandidatePriority);
    const rank = Math.min(...rows.map((row) => row.rank));
    // ── 进度条额度制渠道：按「节奏窗口」排 ────────────────────────
    // OpenCode / KimiCode / Muse / Ollama 这类套餐上游只给已用比例，没有可烧的存量。
    // 它们常常同时有月总额度和周上限，但**周上限才是节奏闸门**：
    // 一周内根本用不完月额度（OpenCode 就是典型），所以「还能不能再烧」
    // 由周窗口决定，不是由月到期日决定。
    //
    // 所以既不按最宽的窗口排（月），也不按最窄的排（Ollama 的 5 小时窗口
    // 两小时后就重置，比不出区别）。节奏窗口由 quota-service 按渠道结构算好
    // （见 pickPaceCandidate），这里照它取 at：
    //   · 有周窗口 → 周（速度闸门）
    //   · 没周有月 → 月（没有周限速时，月就是总量闸门）
    //   · 只有一条额度行（Accio / KimiWork）→ 它自己的到期时间
    if (expiry.mode === "percent") {
      const paceIndex = expiry.paceName
        ? expiry.candidates.findIndex((candidate) => candidate?.name === expiry.paceName)
        : -1;
      const pace = paceIndex >= 0 ? { candidate: expiry.candidates[paceIndex], row: rows[paceIndex] } : null;
      if (pace && pace.row.rank === 0) return { rank, at: pace.row.at };
      // 节奏窗口**真的用尽**（remaining <= 0）→ 账号不可用，其它窗口不能反向救活它。
      //
      // 但「到期时刻已过」只是元数据过期（额度查询没成功 / 被节流跳过），
      // 不能据此判死：否则一次上游超时就会让整批账号同时变成 503。
      // 这两种情况在 quotaCandidatePriority 里都是 rank 3，必须在这里分开。
      const spent = pace?.candidate?.remaining != null && Number(pace.candidate.remaining) <= 0;
      if (pace && pace.row.rank >= 3 && spent) return { rank: 3, at: Number.POSITIVE_INFINITY };
      // 没有节奏窗口信息、或它的数据已过期：退回最早的可用到期时间（旧行为）
      const usable = rows.filter((row) => row.rank === rank).map((row) => row.at);
      if (!usable.length) return { rank, at: Number.POSITIVE_INFINITY };
      return { rank, at: Math.min(...usable) };
    }
    // ── 积分制渠道：按最早到期的「过期不补」桶排 ────────────────
    // 积分是会被烧掉的存量，谁先见底谁先没得用。Bonus Pack / 限时包过期即作废，
    // 必须排在会自己补回的补量包之前 —— 旧实现把 at 改写成月限额到期时间，
    // 让带 Bonus 与不带 Bonus 的账号算出同一个 at，排序退化成配置顺序
    // （用户实测的「明天到期的 Bonus Pack 不先用」）。
    // mode 缺省按积分制处理：月初升级后磁盘上的元数据还没有 mode 字段，
    // 若只认 `=== "credits"`，这段「月限额总闸门」会被整段跳过，
    // 让月包已耗尽、只剩 Bonus 的账号继续当可用并优先使用（真实踩过）。
    // percent 分支在上面已经 return，不会串味。
    //
    // ★ 2026-11-27（W-SEL）：闸门按渠道能力开关，默认仍开。
    //   闸门原本的任务是「订阅型月包耗尽就当用完」，但它对**补量包**型渠道
    //   是误伤：CodeBuddy 的 Monthly 每月刷满（refill: true），耗尽后
    //   Bonus Pack（refill: false，独立到期、过期不补）照常能花 —— 线上 23 个号
    //   Monthly 全是 0，闸门把它们整批打成 rank 3，后面的「按最早到期的过期不补桶
    //   排」整段被跳过，「到期优先」退化成账号存储顺序（12-01 到期的两个号
    //   一次没被用过）。判据来自渠道常量（monthlyGateExempt），不在本文件里
    //   硬编码 provider id；**没有声明标记的渠道行为一字不变**（变异测试钉住）。
    if (rank === 0 && expiry.mode !== "percent" && !isMonthlyGateExempt(account)) {
      const monthlyCandidates = expiry.candidates
        .filter((candidate) => candidate?.state === "time_limited" && isMonthlyQuotaCandidate(candidate));
      if (monthlyCandidates.length) {
        const monthly = monthlyCandidates.map(quotaCandidatePriority);
        const usable = monthly.filter((row) => row.rank === 0);
        if (!usable.length) return { rank: 3, at: Math.min(...monthly.map((row) => row.at)) };
      }
    }
    // ★ 判据必须是 `rank < 0` 优先、且 rank<0 的桶要**绕开 isRefillingWindow**
    //   （2026-11-14 修，别再改回去）。这里原先写 `row.rank === 0 && !isRefillingWindow(...)`，
    //   两个条件各自都会把「日结额度」踢出 urgent：
    //     ① `rank === 0` 漏掉 rank -1 —— quotaCandidatePriority 给
    //        「限时积分 / 今日发放 / 每日积分」（kind: daily）算的就是 **-1**，
    //        含义是「日结、最该先烧」；
    //     ② 就算把判据放宽成 `<= 0`，isRefillingWindow() 仍会对 daily 返回 true
    //        （它按「会自己补回来的窗口」处理），于是又被 `!` 掉。
    //   两处判据互相矛盾：一个说「最该先烧」，另一个说「不参与比较」，结果 urgent 恒空，
    //   整个账号落到函数末尾 `return { rank: 2, at: Infinity }` —— **有效额度信息全被丢弃**。
    //
    //   线上实测（小浣熊 5 个号，限时积分 464/878/1318/1599 + 永久积分 87~1594）：
    //   修复前 5 个号的 urgencyAt 全是 Infinity → 排序退化成配置顺序
    //   （正序/倒序输入得到相反结果，等于没排）→ selectAccountByUrgency 永远选
    //   列表第一个，而那个号恰好限时积分=0 已耗尽。用户反馈的
    //   「没额度的账号还被分流过去」就是这个。
    //
    //   rank -1 的语义就是「这是一笔会过期作废的存量，先烧它」，所以它必须带自己的
    //   到期时刻进入比较，不能因为「名字像日结」就被当成会自己补满的节奏窗口。
    const urgent = rows
      .filter((row, i) => row.rank < 0 || (row.rank === 0 && !isRefillingWindow(expiry.candidates[i])))
      .map((row) => row.at);
    if (urgent.length) return { rank, at: Math.min(...urgent) };

    // 没有**未用尽**的「过期不补」桶：只有永久积分 / 只有会刷回的补量包 /
    // Bonus 已经烧光 —— 这几种账号的可烧存量完全等价（都只剩永久+月包），
    // 没有可比的高低，必须让上层退回轮转。
    //
    // 不能返回 rank 0 + 某个 at：
    //   · 月窗口到期毫秒各不相同（真实查询必然如此）→ at 不等 →
    //     每次都选同一个号，负载全压一个（真实踩过）；
    //   · Bonus 烧光的号也不该被永久钉在前面：它和「从来没 Bonus」的号
    //     剩余额度一样，钉住它等于让真正有用的号排队。

    // ★ 但「所有桶都明确耗尽」必须垫底（rank 3），不能混进上面那档（2026-11-14 修）。
    //   此前一律返回 rank 2，于是「一个积分都没有」的账号与「只剩永久积分」的账号同级
    //   —— 线上实测 trae 的 用户4225307773（每月登录赠送=0 且 签到奖励=0）与
    //   还有 797 分的账号算出同一个 Infinity，排序退回配置顺序，
    //   于是没额度的号照样被分流过去（用户反馈的同一现象）。
    //
    //   判死判据**只认明确的 remaining <= 0**，不认「到期时刻已过」：
    //   后者只是元数据过期（额度查询失败/被节流跳过），据此判死会让一次上游超时
    //   就把整批账号变成 503（见 percent 分支同样的注释）。
    //
    //   两类桶分开数（曾经把 permanent 也塞进同一个 filter，导致计数永远凑不满
    //   candidates.length，判死逻辑形同虚设）：
    //     · 非永久桶：remaining <= 0 即视为该桶烧光
    //     · 永久桶：   remaining > 0 则账号仍然可用（永久积分不会过期）
    //   只有当「没有任何非永久桶还剩额度」**且**「没有可用的永久积分」时才是死号。
    const nonPermanent = expiry.candidates.filter((candidate) => candidate?.state !== "permanent");
    const permanentBuckets = expiry.candidates.filter((candidate) => candidate?.state === "permanent");
    const nonPermanentSpent = nonPermanent.every((candidate) => {
      const remaining = Number(candidate?.remaining);
      return Number.isFinite(remaining) && remaining <= 0;
    });
    const permanentUsable = permanentBuckets.some((candidate) => {
      const remaining = Number(candidate?.remaining);
      // remaining 缺失/非数字 → 不知道该桶剩多少，按可用处理（宁可用错也不误杀）
      return !Number.isFinite(remaining) || remaining > 0;
    });
    const allSpent = nonPermanent.length > 0 && nonPermanentSpent && !permanentUsable;
    if (allSpent) return { rank: 3, at: Number.POSITIVE_INFINITY };

    // 「只剩永久积分」是**可用**账号，且比「什么额度信息都没有」的号更该被选中
    // （它有确定的可烧存量）。给 rank 1 而不是混进 rank 2，否则它会和
    // 从未查过额度的号同级，排序又退化成配置顺序 —— 用户抱怨的同一类问题。
    if (permanentUsable) return { rank: 1, at: Number.POSITIVE_INFINITY };

    return { rank: 2, at: Number.POSITIVE_INFINITY };
  }
  if (!expiry) return { rank: 2, at: Number.POSITIVE_INFINITY };
  if (expiry.state === "time_limited") {
    const at = Date.parse(expiry.expiresAt);
    const remaining = Number(expiry.remaining);
    if (Number.isFinite(remaining) && remaining <= 0) return { rank: 3, at: Number.isFinite(at) ? at : Number.POSITIVE_INFINITY };
    if (Number.isFinite(at) && at > Date.now()) return { rank: 0, at };
    return { rank: 3, at: Number.isFinite(at) ? at : Number.POSITIVE_INFINITY };
  }
  if (expiry.state === "permanent") return { rank: 1, at: Number.POSITIVE_INFINITY };
  if (expiry.state === "expired") {
    const at = Date.parse(expiry.expiresAt);
    return { rank: 3, at: Number.isFinite(at) ? at : Number.POSITIVE_INFINITY };
  }
  return { rank: 2, at: Number.POSITIVE_INFINITY };
}

/** 跨渠道成员严格按账号额度到期排序；相同到期时间由调用方给稳定的成员顺序。 */
export function orderByExpiryPriority(items, accountOf = (item) => item, orderOf = null) {
  return items
    .map((item, index) => ({ item, index, order: orderOf ? Number(orderOf(item)) : index, ...quotaPriority(accountOf(item)) }))
    .sort((a, b) => a.rank - b.rank || a.at - b.at || a.order - b.order || a.index - b.index)
    .map(({ item }) => item);
}

/** 上游明确报额度不足时，优先只耗尽今日桶；没有今日桶才耗尽其它限时桶。 */
export function markAccountQuotaExhausted(account) {
  const expiry = account?.meta?.quotaExpiry;
  if (!expiry) return null;
  if (Array.isArray(expiry.candidates) && expiry.candidates.length) {
    const daily = expiry.candidates.filter(isDailyQuotaCandidate);
    const limited = expiry.candidates.filter((candidate) => candidate.state === "time_limited");
    for (const candidate of daily.length ? daily : limited) candidate.remaining = 0;
  } else if (expiry.state === "time_limited") {
    expiry.remaining = 0;
  }
  return expiry;
}

/** 今日额度按其重置时刻恢复，不被渠道通用的次日凌晨冷却多锁数小时。 */
export function dailyQuotaCooldownMs(account, fallbackMs, now = Date.now()) {
  const candidates = account?.meta?.quotaExpiry?.candidates;
  if (!Array.isArray(candidates)) return fallbackMs;
  const resets = candidates
    .filter(isDailyQuotaCandidate)
    .map((candidate) => Date.parse(candidate?.expiresAt))
    .filter(Number.isFinite);
  if (!resets.length) return fallbackMs;
  return Math.max(0, Math.min(fallbackMs, Math.min(...resets) - now));
}

/**
 * 429（额度用完）的冷却时长：取**所有额度桶里最近的将来重置时间**。
 *
 * ── 为什么不复用 dailyQuotaCooldownMs ────────────────────
 * dailyQuotaCooldownMs 只认「日额度」（kind=daily / 名字带今日·每日·限时），
 * 因为它服务于 402 的语义 ——「这一份按天发的额度耗尽了」。
 *
 * 但 429 说的是「这个号现在用不了」，与该号哪一份额度耗尽无关。
 * CodeBuddy 就是典型反例（实测 quotaExpiry.candidates）：
 *   Total Points   kind=permanent  expiresAt=null
 *   Monthly        kind=monthly    expiresAt=2026-11-30 23:59:59
 *   Bonus Pack 1   kind=window     expiresAt=2026-11-02 08:54:16
 *   Bonus Pack 2   kind=window     expiresAt=2026-11-03 09:58:53
 *   …
 * 它的额度是按**一个个 Bonus Pack** 发的，每个包各有到期时间，名字里既没有
 * 「今日/每日/限时」也不带 kind=daily —— 全被 isDailyQuotaCandidate 滤掉，
 * 于是 candidates 筛空、退回到硬编码的「次日 04:00」。而实际每个号、
 * 每个包的重置时刻都不一样（上例最早是 08:54，不是 04:00）。
 *
 * 所以这里不筛 kind，直接取所有**将来**的 expiresAt 里最早的那个。
 * 拿不到任何将来时间才退回 fallbackMs。
 *
 * @param {object} account
 * @param {number} fallbackMs 无可用重置时间时的兜底冷却
 * @param {number} [now]
 */
export function quotaResetCooldownMs(account, fallbackMs, now = Date.now()) {
  const candidates = account?.meta?.quotaExpiry?.candidates;
  if (!Array.isArray(candidates)) return fallbackMs;
  const resets = candidates
    .map((candidate) => Date.parse(candidate?.expiresAt))
    // 只认「将来」的时刻：已经过期的桶重置了也拿不回额度
    .filter((t) => Number.isFinite(t) && t > now);
  if (!resets.length) return fallbackMs;
  // 最早的那个点之后再试；不超过 fallback，避免异常数据把号锁太久
  return Math.max(0, Math.min(fallbackMs, Math.min(...resets) - now));
}

function priorityPool(pool) {
  const rows = pool.map((account, index) => ({ account, index, ...quotaPriority(account) }));
  const best = Math.min(...rows.map((row) => row.rank));
  return rows
    .filter((row) => row.rank === best)
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map((row) => row.account);
}

/**
 * 选账号。返回解密后的 { account, accessToken, refreshToken, needsRefresh } 或 null。
 */
export function selectAccount(accounts, providerId, keyringKeyFn, { expiryPriority = false } = {}) {
  const pool = expiryPriority
    ? priorityPool(listEnabledAccounts(accounts, providerId))
    : listEnabledAccounts(accounts, providerId);
  if (pool.length === 0) return null;
  const account = expiryPriority ? pool[0] : null;
  if (!expiryPriority) {
    const cursorKey = Array.isArray(providerId) ? providerId.join(",") : providerId || "*";
    const idx = (cursors.get(cursorKey) || 0) % pool.length;
    cursors.set(cursorKey, idx + 1);
    return withCredentials(pool[idx], keyringKeyFn);
  }
  return withCredentials(account, keyringKeyFn);
}

/**
 * 选号（直连路径）：**粘住当前账号，只在更早到期者出现时才切**。
 *
 * ── 规则（用户明确要求）────────────────────────────────────
 * 1. 一直用当前账号；
 * 2. 只有当**另一个账号的到期时间比当前账号更早**时才切过去；
 * 3. 当前账号不可用（冷却 / 凭证失效）时才换下一个。
 *
 * 换句话说：账号切换的判据是「谁更早到期」这个**阈值事件**，不是每次请求
 * 重新排序。此前实现按请求重新比较 + 同分轮转，结果同一个分组里的请求
 * 在不同账号间来回跳（实测日志里 acct-1336 / acct-89ac / acct-db9 交替出现），
 * 上游的提示词缓存按账号隔离，来回跳等于每次都在冷启动。
 *
 * ── 为什么「更早」才切 ──────────────────────────────────
 * 额度是按到期时刻作废的：手上最早的额度必须先烧，所以一旦出现一个
 * 到期更早的账号，就应该立刻切过去；而当前账号如果已经是最早的，
 * 就没有理由换 —— 换掉只会丢掉已经热起来的缓存。
 *
 * @param {object} current 当前正在用的账号（可空）
 * @param {number} currentAt 当前账号的到期时刻（ms，可空）
 * @param {boolean} currentUsable 当前账号是否仍可用
 */
export function selectAccountByUrgency(accounts, providerId, keyringKeyFn, {
  current = null,
  currentAt = null,
  currentUsable = true,
} = {}) {
  const pool = listEnabledAccounts(accounts, providerId);
  if (pool.length === 0) return null;

  const scored = pool.map((account, index) => ({ account, index, ...quotaPriority(account) }));
  // 当前账号被标记为不可用（冷却 / 凭证失效 / 已不在池里）：它不该再参与本轮比较，
  // 否则「它到期更早」会让它被重新选中，等于没换号。
  const usable = current && !currentUsable
    ? scored.filter((row) => row.account.id !== current.id)
    : scored;
  const candidates = usable.length ? usable : scored;
  const best = candidates.reduce((acc, row) => (row.rank < acc.rank ? row : acc), candidates[0]);

  // 当前账号仍可用：只有当某个账号的到期时间**严格更早**时才切。
  if (current && currentUsable && candidates.some((row) => row.account.id === current.id)) {
    if (!Number.isFinite(currentAt)) return withCredentials(current, keyringKeyFn);
    const better = candidates.filter((row) => row.rank <= 0 && row.at < currentAt);
    if (better.length === 0) return withCredentials(current, keyringKeyFn);
    // 有更早到期的：切到其中最早的（同分取列表靠前的，结果稳定）
    better.sort((a, b) => a.at - b.at || a.index - b.index);
    return withCredentials(better[0].account, keyringKeyFn);
  }

  // 没有当前账号（首次 / 已失效）：选最优。
  const urgent = candidates.filter((row) => row.rank === best.rank);
  if (urgent.length === 1) return withCredentials(urgent[0].account, keyringKeyFn);
  // 同紧急度：按列表顺序取第一个（**不轮转**），保证同一场景选号稳定可预期。
  urgent.sort((a, b) => a.at - b.at || a.index - b.index);
  return withCredentials(urgent[0].account, keyringKeyFn);
}

/** 取某账号的「最紧急到期时刻」，供 selectAccountByUrgency 的 sticky 比较使用。 */
export function accountUrgencyAt(account) {
  return quotaPriority(account).at;
}

/**
 * 该账号的额度是否**已明确耗尽**（供上游候选池 excludeQuotaDead 严格剔除）。
 *
 * ── 为什么需要这个导出（2026-11-14）──────────────────────────
 *   死号留在候选池里的代价（一次注定失败的上游调用 + 客户端 429/402）
 *   上面 quotaPriority 里的判死注释已经写透，这里不重复。
 *
 * ★ 但**不能复用 quotaPriority 的 rank**（2026-11-14 二修，线上事故）：
 *   rank 混着两种语义 ——「排序垫底」和「真死号」。credits 分支的 monthly 闸门
 *   `!usable.length → rank 3` 只是「月包桶垫底」的排序语义，不是死号：
 *   线上实例 zcode-bigmodel（GLM Coding Max）的套餐桶 remaining 恒 0
 *   （订阅型，真正的闸门是 5 小时窗口 / 周限额两个桶，当时分别剩 25329/24490），
 *   却被 monthly 闸门打成 rank 3 → 复用 rank 的第一版把健康号当死号踢出池子
 *   → glm-5.3-flash 分组 sticky 粘着的成员消失，全组 503「暂无可用成员」。
 *   所以这里独立实现「明确耗尽」判据，不走 quotaPriority 的任何提前 return。
 *
 * ★ 判据与 quotaPriority 末段的 allSpent 完全同口径：
 *   · 非永久桶任一 remaining > 0（或缺失/非数字）→ 活；
 *   · 只有永久桶的账号永不判死（autoclaw-cn 元数据恒 0 但实测可用，宁放过不误杀）；
 *   · 全部非永久桶明确 <= 0 且无可用永久桶 → 死。
 * ★ 只认上游明确报出的 remaining <= 0，不认「到期时刻已过」（元数据过期 ≠ 死）。
 * ★ ollama 特例：Weekly 是总闸门（Session 会自己刷回），Weekly 明确 <= 0 即死。
 */
export function isQuotaExhausted(account) {
  const expiry = account?.meta?.quotaExpiry;
  const candidates = expiry?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return false;
  if (account?.provider === "ollama") {
    const weekly = candidates.find((candidate) => candidate?.name === "Weekly");
    return weekly?.remaining != null && Number(weekly.remaining) <= 0;
  }
  const alive = (candidate) => {
    const remaining = Number(candidate?.remaining);
    // remaining 缺失/非数字 → 不知道该桶剩多少，按活处理（宁可用错也不误杀）
    return !Number.isFinite(remaining) || remaining > 0;
  };
  // 进度条额度制（percent）：节奏窗口是可用性闸门（quota-service 的 pickPaceCandidate），
  // 它明确 remaining<=0 → 本周期一点额度都没有，月窗口不能反向救活（quotaPriority
  // percent 分支的既有语义）。「到期时刻已过」不算，等 refreshExpiredQuotas 重查。
  //
  // ★ 积分回退渠道（目前只有 MiniMax，由渠道常量 quotaBalanceOutlivesWindow 声明）：
  //   套餐窗口用满后官方客户端会回退到积分，所以窗口 remaining<=0 不等于账号不可用。
  //   只有声明了该能力的渠道，才在「存在非百分比的数值桶 remaining>0」时放行，
  //   交给上游裁决；未声明的渠道（Ollama 的 USD 余额 / CodeArts 的套餐积分 /
  //   MuseWeb 的 Extra Tokens 等）一律照旧判死 —— 行为一字不变。
  if (expiry.mode === "percent" && expiry.paceName) {
    const pace = candidates.find((candidate) => candidate?.name === expiry.paceName);
    if (pace?.remaining != null && Number(pace.remaining) <= 0) {
      if (isQuotaBalanceOutlivesWindow(account)) {
        const hasUsableBalanceBucket = candidates.some(
          (candidate) => candidate && !candidate.percent && candidate.remaining != null && Number.isFinite(Number(candidate.remaining)) && Number(candidate.remaining) > 0,
        );
        if (hasUsableBalanceBucket) return false;
      }
      return true;
    }
    return false;
  }
  const nonPermanent = candidates.filter((candidate) => candidate?.state !== "permanent");
  if (nonPermanent.length === 0) return false; // 只有永久桶：不判死
  if (nonPermanent.some(alive)) return false;
  const permanentBuckets = candidates.filter((candidate) => candidate?.state === "permanent");
  return !permanentBuckets.some(alive);
}

function withCredentials(account, keyringKeyFn) {
  const oauth = openOAuth(keyringKeyFn(), account.oauth);
  return {
    account,
    accessToken: oauth.accessToken,
    refreshToken: oauth.refreshToken,
    needsRefresh: needsRefreshFor(account, oauth),
  };
}

/** 上游 401 后标记账号失效（内存位 + 落盘由调用方决定）；lastError 可选带上失效原因 */
export async function markAccountInvalid(account, persist, lastError = null) {
  account.status = "credential_invalid";
  if (lastError) account.lastError = String(lastError).slice(0, 200);
  if (persist) await persist(account.id, { status: "credential_invalid" });
}
