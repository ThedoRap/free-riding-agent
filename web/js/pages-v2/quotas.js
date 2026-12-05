/**
 * 额度页（pages-v2，C4 批 1；UI-1 重做 2026-11-26）
 *
 * ── 页面类型：列表型（分组卡 + 组内账号卡网格）
 *   验收：首屏可见行数（桌面 ≥10 / 移动 ≥1）+ 每个操作按钮点一次有副作用
 *   ★ 本页的「行」= 渠道分组卡内的账号卡；首屏行数按「账号卡」计。
 *
 * ── 数据口径（**一律不许在本文件里推导**）
 *   creditTotals / aggregateQuotaItems / summarizeQuota / quotaRows（窗口归一）
 *   是之前多轮定下的唯一实现（见 ui.js 与 server/services/quota-service.js）。
 *   本页只负责「怎么摆」，不负责「怎么算」。
 *   （quotaRemainPercent 仍由账号页使用；本页的比例一律来自 creditTotals 的
 *     remaining/total 与 head 的结构化结果，两者同源同向。）
 *
 * ── UI-1 改了什么（只改版式与数字格式）
 *   ① 数据带：五格统一成「标签 12 / 主值 22·600 / 补充 12」文法，主值只放结论，
 *      组合值拆到下行（旧实现把 `271242.23 / 326507 · 余…` 塞进主值，被截断）。
 *   ② 「积分消耗」→「用量」区：积分栏 / Token 栏左右并排，渠道按消耗排行，
 *      横条长度 ∝ 占比且用该渠道固定分类色；只有一栏 ≥ 3 个渠道时才画 ≤140px 小圆环
 *      （旧实现给单个渠道画了个 100% 的圆环）。
 *   ③ 数字统一走 fmtNumber（千分位 / 最多两位小数），token 用 fmtToken（中文单位）。
 *   ④ 渠道分组头 48px：图标 · 名 · N 个账号 · 右侧主指标 + 120px 迷你条 ·
 *      失败圆点数字 · 箭头（旧实现是「渠道大数字 + 账号行」说两遍）。
 *   ⑤ 账号改用卡片网格（minmax(320px,1fr)），一条窗口一条进度条，
 *      进度条不再横跨整行 960px；账号名走 maskIdentifier 脱敏；
 *      去掉账号行里重复的渠道图标；失败账号给出可读原因。
 *
 * ★ 零假功能：所有渲染出的按钮都有 handler（4 个委托 + 分页 + 折叠 + 来源筛选）
 */

import { apiGet, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { channelLogo } from "../channel-logos.js";
import { pieChart } from "./logs.js";
import {
  familyMeta,
  creditTotals,
  quotaRows,
  quotaRowView,
  fmtNumber,
  fmtToken,
  fmtPercent,
  maskIdentifier,
  familyColorIndex,
  allocateFamilyTones,
  formatDateTime,
  museWebCreditBlock,
} from "../ui.js";

const PER_PAGE = 50;

const state = {
  quotas: [],
  loading: true,
  error: null,
  source: "all",
  collapsed: null,
  quotaPages: {},
  // ── 积分消耗统计（2026-11-20）
  creditStats: null,     // /api/credit-stats 的 data
  creditRange: "today",  // 区间：与调用记录页同一套 preset
  creditLoading: false,
  creditError: null,
};

let container = null;
let bindAbort = null;

// ════════════════════════════════════════════════════════════
// 小工具
// ════════════════════════════════════════════════════════════

/**
 * 剩余比例 → 语气（沿用既有阈值：≤10 危险 / ≤30 警告 / 其余强调色）。
 * `null` / 非数字 → 无语气（不能当成 0%：那是「快见底」的信号）。
 */
function toneOf(pct) {
  if (pct === null || pct === undefined || pct === "") return "";
  const n = Number(pct);
  if (!Number.isFinite(n)) return "";
  return n <= 10 ? "danger" : n <= 30 ? "warn" : "";
}

/**
 * 比例钳回 0–100。
 *
 * ★ 返工 P2：余额回升（充值 / 每日刷新）时 `remaining > total`，真实数据里会算出
 *   150% 这种数。旧版 creditHeadline 走 percent() 钳到 100，本批第一版没钳。
 *   条宽与显示都用钳后的值；原始比例另行放进 title。
 */
function clampPct(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

/**
 * 进度条文法（全页共用）：标签左 / 数值右 / 条在下，三者同宽。
 *
 * @param {object} o
 * @param {string} o.label   左标签
 * @param {string} o.value   右数值（已格式化、已 esc）
 * @param {number|null} o.pct 剩余比例（0–100）；**null / undefined = 不画条**
 * @param {string} [o.tone]  覆盖语气（默认按 pct 阈值）
 * @param {string} [o.title] 悬停提示（完整说明，含日期）
 * @param {string} [o.badge] 附加小标记（如「主口径」）
 *
 * ★ 返工 P1-1：判空必须用 `pct == null`，不能 `Number.isFinite(Number(pct))` ——
 *   `Number(null) === 0`，于是调用方明确传的「不画条」哨兵被当成 0% 画了一条
 *   红条（仅余额渠道一屏几十条无意义的红细条）。
 */
function formatRowExpiry(raw, { isWindow = false, prefix = "" } = {}) {
  if (!raw) return "";
  const ms = typeof raw === "number" ? raw : Date.parse(raw);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const formatted = formatDateTime(ms);
  if (!formatted || formatted === "—") return "";
  return `${prefix || (isWindow ? "重置" : "到期")} ${formatted}`;
}

function isWindowRow(row) {
  return Boolean(row?.q?.percent) || /窗口|周限额|月限额|滚动/.test(String(row?.displayName || row?.name || ""));
}

function meter({ label, value, pct, tone = "", title = "", badge = "", sub = "", main = false }) {
  const safePct = pct == null ? null : clampPct(pct);
  const cls = tone || toneOf(safePct);
  const bar = safePct === null
    ? ""
    : `<span class="qmeter__track"><span class="qmeter__fill ${cls}" style="width:${safePct.toFixed(1)}%"></span></span>`;
  return `<div class="qmeter${main ? " qmeter--main" : ""}">
    <div class="qmeter__head">
      <span class="qmeter__label"${title ? ` title="${esc(title)}"` : ""}>${esc(label)}${badge}</span>
      <span class="qmeter__value ${cls === "danger" ? "is-bad" : cls === "warn" ? "is-warn" : ""}">${value}</span>
    </div>
    ${bar}
    ${sub ? `<div class="qmeter__sub">${esc(sub)}</div>` : ""}
  </div>`;
}

/**
 * 把上游错误原文翻成「用户能据以行动」的一句话（返工 P2）。
 *
 * ── 为什么需要
 *   旧版失败卡直接印上游原文：`authorization_verify_error`、
 *   `MiniMax HTTP 401`、`invalid user token: token has invalid claims: token is expired`
 *   —— 用户看不懂，也不知道该做什么。而上游碰巧返回中文的
 *   （AutoClaw「用户未登录，请重新登录」）反而可读 —— 可读性取决于上游措辞，不稳定。
 *
 * ── 规则（顺序敏感：先具体、后兜底）
 *   1. 原文本身已经是可读中文（含 CJK）→ 原样返回（别再叠一层翻译）
 *   2. 401 / authorization_verify_error / invalid_grant / token 过期 / 用户未登录 /
 *      凭证已失效 → 「登录态已失效，请重新登录」
 *   3. 429 / rate limit / too many requests → 「上游限流，稍后重试」
 *   4. 超时 / ETIMEDOUT / ESOCKETTIMEDOUT / fetch failed / ECONNRESET / ENOTFOUND
 *      → 「上游超时或网络不通」
 *   5. 其余 → 原文（调用方截断到一行，完整内容进 title）
 *
 * @param {string} text 上游错误原文
 * @returns {string} 人话
 */
export function describeQuotaFailure(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "查询失败（上游未返回原因）";
  const lower = raw.toLowerCase();
  // ① 已知具体语义优先（含上游本来就用中文说的那两种）——
  //    这两句虽然「是中文」，但措辞本身没说清该做什么，统一成一句可执行的。
  if (/authorization_verify_error|invalid_grant|invalid user token|token is expired|token has expired|token expired|unauthorized|\b401\b/.test(lower)
    || /用户未登录|凭证已失效|登录.{0,4}失效/.test(raw)) {
    return "登录态已失效，请重新登录";
  }
  if (/\b429\b|rate.?limit|too many requests|请求过于频繁/.test(lower)) {
    return "上游限流，稍后重试";
  }
  if (/timeout|timedout|etimedout|esockettimedout|fetch failed|econnreset|enotfound|eai_again|socket hang up|network/.test(lower)
    || /超时|网络不通|连接失败/.test(raw)) {
    return "上游超时或网络不通";
  }
  // ② 其余已经是可读中文的原文：原样（不再叠一层翻译）
  if (/[\u4e00-\u9fff]/.test(raw)) return raw;
  // ③ 兜底：原文交给调用方截断，完整内容进 title
  return raw;
}

/**
 * 账号主结论：结构化数据（文案 + 条长 + 语气），由调用方决定怎么摆。
 *
 * ── 百分比只有一种写法（返工 P2）
 *   主行与副行统一成「`剩余 X / Y` + 右侧百分比」，不再出现
 *   `剩余 594.98 / 1,700（35%）` 与 `剩余 594.98 / 1,200 50%` 并存。
 *   所以这里返回 `value`（绝对数）与 `pct`（百分比），由 meter 拼。
 */
function headlineOf(t) {
  // ★ 返工 P2：钳到 0–100（余额回升时剩余可能大于总量）
  const rawPct = (remain, total) => (Number(total) > 0 ? (Number(remain) / Number(total)) * 100 : null);

  // 每日配额：口径是「今天还剩多少 / 日额」
  if (t.dailyQuota) {
    const quota = Number(t.dailyQuota.quota) || 0;
    const rem = Math.max(0, Math.min(Number(t.remaining) || 0, quota));
    const pct = clampPct(rawPct(rem, quota)) ?? 0;
    return {
      value: `今日剩余 ${esc(fmtNumber(rem))} / ${esc(fmtNumber(quota))}`,
      pct,
      tone: toneOf(pct),
      bar: true,
    };
  }
  // 百分比轴：上游只给比例，没有绝对量。标出主窗口名；
  // 其它窗口**不再塞进同一行**（账号卡下面每个窗口各有一条进度条）。
  if (t.percentMode) {
    const pct = clampPct(Math.round(Number(t.remaining) || 0)) ?? 0;
    const win = t.primaryWindow || "";
    return {
      value: `${win ? `${esc(win)}剩余` : "剩余"}`,
      pct,
      tone: toneOf(pct),
      bar: true,
    };
  }
  // 仅余额：没有分母，给余额不给比例（画条只会永远满格）
  const fmt = t.unit === "词元" ? fmtToken : fmtNumber;
  if (t.hasTrueTotal === false) {
    return {
      value: `余额 ${esc(fmt(t.remaining))}`,
      pct: null,
      tone: t.remaining > 0 ? "" : "danger",
      bar: false,
    };
  }
  // 有真分母：剩余 / 总量 + 比例 —— 与账号页的百分比同源
  const pct = clampPct(rawPct(t.remaining, t.total)) ?? 0;
  return {
    value: `剩余 ${esc(fmt(t.remaining))} / ${esc(fmt(t.total))}`,
    pct,
    tone: toneOf(pct),
    bar: t.total > 0,
  };
}

/**
 * 套餐明细：**日期只出现一次**。
 *
 * 旧实现是「限时·到期 2026-12-02 23:59:59 到 7 个包（每包 300），2026/12/2 23:59:59 到期」
 * —— 同一个日期在一句话里出现了两次（一次来自套餐明细、一次来自额度行的 note）。
 * 现在：套餐行只报「开通 / 到期」；额度行的 note（含包数与日期）压到悬停提示里。
 */
function planLines(item) {
  const details = Array.isArray(item.planDetails) ? item.planDetails : [];
  if (details.length === 0) return [];
  const date = (value) => (value ? esc(formatDateTime(value)) : "");
  return details.map((detail) => {
    const start = date(detail.startedAt);
    const end = date(detail.expiresAt);
    const range = start && end ? `开通 ${start} → 到期 ${end}` : end ? `到期 ${end}` : start ? `开通 ${start}` : "";
    const name = detail.name ? `<span class="qcard__planName">${esc(detail.name)}</span>` : "";
    // 分隔点用 CSS 间距而不是一个「·」文本节点：单个字符只有 3px 宽，
    // 布局体检会记成过小元素，而且它是装饰、不承载信息。
    return `${name}${range ? `<span class="qcard__dates">${range}</span>` : ""}`;
  }).filter(Boolean);
}

/**
 * 额度行的来源说明（如「剩 7 个包（每包 300）」）——只留包数，日期交给悬停提示。
 * 依据：这句 note 是**补充**，不是主数字；把它和到期时间挤在一句话里
 * 正是用户抱怨的「一条说明里日期重复」。
 */
function noteWithoutDate(note) {
  return String(note || "")
    .replace(/[，,]\s*\d{4}[/-]\d{1,2}[/-]\d{1,2}[^，,]*$/u, "")
    .replace(/\s+$/, "");
}

/**
 * 「只有余额」口径的账号，这个 0 到底是哪一种（UI-2 E5，**纯展示分类，不改任何计算**）。
 *
 * ── 为什么要分
 *   线上分组头里 AutoClaw / KukuAI / CodeArts / KimiCode 都写着「余额 0」。打开
 *   `/api/quotas` 的原始返回逐条核对（2026-11-26，72 条）后是三种完全不同的情况：
 *     · **真的 0**（AutoClaw 15 条 / KukuAI 1 条）—— 网关确实读到了
 *       `wallets.total_balance = 0`，`quotas` 里有「积分: {balance: 0}」。
 *       用完积分后上游照常返回 0，这是有效读数，页面不该改口。
 *     · **查询失败**（CodeArts 1 条）—— `error` 字段是 null，但 `detail` 里
 *       `statistics.error = "HTTP 401"`、`benefit.error = "HTTP 401"`，
 *       note 原文是「订阅统计未读到：HTTP 401；福利池未读到：HTTP 401」。
 *       两个接口都是 401 —— 这是**没读到**，不是「读到 0」。
 *     · **无数据**（KimiCode 1 条）—— note 是「用量端点暂未返回窗口数据」，
 *       既没有余额读数也没有报错。
 *   旧版把三种都归进「仅余额」并统一显示「余额 0」，等于替上游下了结论。
 *
 * @returns {"read"|"failed"|"nodata"} read = 有真实余额读数
 */
export function balanceKind(item) {
  const quotas = item?.quotas || {};
  const hasReading = Object.values(quotas).some((q) => q && (q.balance != null || Number(q.total) > 0));
  if (hasReading) return "read";
  const detail = item?.detail || {};
  const detailErr = Object.values(detail).some((v) => v && typeof v === "object" && v.error);
  const note = String(item?.note || "");
  if (detailErr || /HTTP\s*[45]\d\d|未读到|读取失败|查询失败|不可用/i.test(note)) return "failed";
  return "nodata";
}

// ════════════════════════════════════════════════════════════
// 账号卡（导出的 accountLine 是它的纯函数入口，便于测试）
// ════════════════════════════════════════════════════════════

/**
 * 卡片名后面的 id 尾号（UI-2 E2）。
 *
 * ── 为什么需要
 *   线上三张 MiniMax 失败卡的标题都是「MiniMax」—— 脱敏把不同的账号 ID 掩成了
 *   同一个形状，用户无法把它们和账号页上的行对上，也不知道该去重登哪一个。
 *   同一个渠道分组内出现同名卡时，追加账号 id 的尾 4 位（12px / ink-3）。
 *   不同名时不显示 —— 否则每张卡尾巴上都挂一串 id，纯噪音。
 *
 * @returns {string} 可直接插进 HTML 的片段（空串 = 不显示）
 */
export function accountIdTail(item) {
  const id = String(item?.id || "");
  if (!id) return "";
  const tail = id.slice(-4);
  if (!tail) return "";
  return `<span class="qcard__id" title="账号 id 尾号（用于与账号页核对）">…${esc(tail)}</span>`;
}

/**
 * 一个账号的卡片。
 *
 * ── 为什么是卡片而不是一行
 *   旧实现一行摘要里同时塞「账号名 + 套餐 + 主数字 + 明细」，行高被撑到 60px+，
 *   而 1440 宽下右侧 900px 全是空气。改成卡片网格后，一屏能并排三张，
 *   每张只承载一个账号的额度，横排阅读不需要跨屏扫视。
 *
 * 导出仅为可测试（纯函数，无副作用、不读模块 state）。
 *
 * @param {object} item  /api/quotas 的一个条目
 * @param {object} [ctx] { duplicateName: boolean } —— 同组内有脱敏后同名的账号时为 true
 */
export function accountLine(item, ctx = {}) {
  // 没有备注名时退回「未命名账号」，套餐名照常显示在右手边 ——
  // 不拿套餐名顶替账号名（`go` 这类套餐名会读起来像账号名，反而更迷惑）。
  const rawName = item.label || "未命名账号";
  const masked = maskIdentifier(rawName);
  const idTail = ctx.duplicateName ? accountIdTail(item) : "";
  const nameHtml = `<span class="qcard__name">${esc(masked)}${idTail}</span>`;
  // 套餐名与账号名重复时不再渲染：免密钥渠道的 plan 是「渠道名 · 免密钥」，
  // 与账号名说的是同一件事，重复一次既占宽度又会被 ellipsis 截断。
  const planText = String(item.plan || "");
  const plan = planText && !(planText.includes(rawName) || (item.noteOnly && planText.includes(masked)))
    ? `<span class="qcard__plan" title="${esc(planText)}">${esc(planText)}</span>`
    : "";

  // ── 查询失败：脱敏名 + 危险标签 + 一句人话原因（原文进 title）
  //   ★ 返工 P2：原因先走 describeQuotaFailure 翻成人话；原文仍完整放进 title，
  //     排障时能拿到。卡片是紧凑的（不带 meters / meta），避免被同行高卡撑高。
  if (item.error) {
    const readable = describeQuotaFailure(item.error);
    return `<article class="qcard qcard--error">
      <div class="qcard__head">
        ${nameHtml}
        <span class="tag tag-danger">查询失败</span>
      </div>
      <p class="qcard__err" title="${esc(item.error)}">${esc(readable)}</p>
    </article>`;
  }

  // ── 说明型账号（免密钥渠道）：只有 note，没有额度数字
  //   必须先于「仅余额」分支 —— 否则 creditTotals 的兜底 remaining=0 会把它
  //   渲染成「余额 0」，那是在撒谎（真实事实是「上游不提供额度接口」）。
  if (item.noteOnly) {
    return `<article class="qcard">
      <div class="qcard__head">${nameHtml}${plan}</div>
      <p class="qnote">${esc(item.note || "上游未提供余额接口")}</p>
    </article>`;
  }

  // ── museweb：双轴（每周比例 + 永久词元），走既有块，不在这里重算
  if (item.creditSummary?.displayKind === "museweb") {
    return `<article class="qcard">
      <div class="qcard__head">${nameHtml}${plan}</div>
      <div class="qcard__body">${museWebCreditBlock(item.creditSummary)}</div>
    </article>`;
  }

  const t = creditTotals(item);
  const rows = quotaRows(item);

  // ── 仅余额型：一处余额 + 一句口径说明（返工 P1-1）
  //   旧稿 headline 写一次「余额 N」、meter 再写一次，且 meter 还画了条红条
  //   （因为 pct 传 null 被 Number(null)=0 当成 0%）。现在余额只在 meter 的值里
  //   出现一次、不画条，说明文字用 12px 的 .qnote 常显（不靠 title 才看得见）。
  if (t.hasTrueTotal === false) {
    const metaBits = [];
    const planRows = planLines(item);
    if (planRows.length) metaBits.push(...planRows);
    const sourceNotes = [];
    for (const row of rows) {
      const clean = noteWithoutDate(row.q?.note);
      if (!clean) continue;
      // 窗口行的 resetAt 是「下次重置」而不是到期，别给它的说明挂「到期 …」后缀。
      const withExp = row.resetAt > 0 && planRows.length === 0 && !row.q?.percent
        ? `${clean}（到期 ${formatDateTime(row.resetAt)}）`
        : clean;
      if (!sourceNotes.includes(withExp)) sourceNotes.push(withExp);
    }
    if (sourceNotes.length) metaBits.push(...sourceNotes.map((n) => `<span class="qcard__src">${esc(n)}</span>`));
    /**
     * ★ UI-2 E5：「仅余额」里混着两种完全不同的东西。
     *   · 有余额读数（AutoClaw / KukuAI / CatPaw）→ 余额 0 就是 0，照原样显示
     *   · 上游接口根本没读到（CodeArts：statistics / benefit 两个 HTTP 401；
     *     KimiCode：用量端点没有返回窗口数据）→ **不能显示成「余额 0」**，
     *     那是替上游下结论。这时改说「查询失败」+ 原来的 note（原文进 title）。
     *   数字口径一点没动：remaining / total / used 与 creditTotals 完全一致，
     *   这里只决定这句话怎么写。
     */
    const kind = balanceKind(item);
    if (kind !== "read") {
      const reason = String(item.note || "上游未返回余额数据").trim();
      return `<article class="qcard${kind === "failed" ? " qcard--error" : ""}">
        <div class="qcard__head">${nameHtml}${plan}</div>
        <div class="qcard__meters">
          ${meter({
            label: kind === "failed" ? "查询失败" : "额度",
            value: kind === "failed" ? "—" : "上游未返回",
            pct: null,
            tone: kind === "failed" ? "danger" : "",
            main: true,
            title: reason,
          })}
        </div>
        <p class="qnote${kind === "failed" ? " is-bad" : ""}" title="${esc(reason)}">${esc(reason)}</p>
        ${metaBits.length ? `<div class="qcard__meta">${metaBits.join("")}</div>` : ""}
      </article>`;
    }
    // ★ 2026-12-03：余额口径里可能混着百分比窗口（MiniMax 套餐的 5 小时 / 周窗口）。
    //   后端 creditSummary 按「余额语义」汇总（hasTrueTotal=false，窗口不参与积分口径），
    //   但窗口行本身仍是一条可画的百分比额度。实际渲染确认过：不在这里补渲染，
    //   用户只能看到余额一行，窗口两行整块丢失。这里只补窗口行的呈现，
    //   余额口径（t.remaining / t.total）一个数字都不动。
    const windowRows = rows.filter((row) => row.q?.percent);
    const datedCreditRows = rows.filter((row) => !row.q?.percent && row.resetAt > 0);
    // 余额的「到期」只取**非窗口**的数值行（MiniMax 是积分行的套餐到期）。
    // 窗口行的 resetAt 是「下次重置」，不是到期 —— 绝不能给余额挂
    // 「到期 <5 小时窗口重置时间>」。没有带日期的数值行时不显示到期，
    // 也不回落到 item.expiry（percent 模式下它被写成周窗口的重置时间）。
    const expiringRows = windowRows.length > 0
      ? datedCreditRows
      : rows.filter((r) => r.resetAt > 0);
    const earliestTs = windowRows.length > 0
      ? (datedCreditRows[0]?.resetAt || null)
      : (expiringRows[0]?.resetAt || item.expiry?.[0]?.expiresAt || null);
    const balanceSub = formatRowExpiry(earliestTs, { prefix: expiringRows.length > 1 ? "最近到期" : "到期" });
    const windowMeters = windowRows.map((row) => {
      const view = quotaRowView(row);
      const rowSub = formatRowExpiry(row.resetAt, { isWindow: true });
      return meter({
        label: view.label,
        value: esc(view.value),
        pct: view.pct,
        tone: view.tone,
        title: row.q?.note || rowSub,
        sub: rowSub,
      });
    }).join("");
    return `<article class="qcard">
      <div class="qcard__head">${nameHtml}${plan}</div>
      <div class="qcard__meters">
        ${meter({
          label: "余额",
          value: esc(fmtNumber(t.remaining)),
          pct: null,
          tone: "",
          sub: balanceSub,
          main: true,
        })}
        ${windowMeters}
      </div>
      <p class="qnote">${windowRows.length > 0 ? "积分只返回余额，没有总额度" : "上游只返回余额，没有总额度"}</p>
      ${metaBits.length ? `<div class="qcard__meta">${metaBits.join("")}</div>` : ""}
    </article>`;
  }

  const head = headlineOf(t);

  // 主进度条已经表达的口径不再重复一遍：
  //   · 每日配额 → 由主进度表达（「每日积分」行会算成余额，重复且误导）
  //   · 百分比轴 → 主窗口由主进度表达
  const seenLabels = new Set();
  if (t.dailyQuota) seenLabels.add("每日积分");
  if (t.percentMode && t.primaryWindow) seenLabels.add(t.primaryWindow);

  // ── 主进度在前 ──
  // ★ 主结论与主进度条**只出现一次**：旧稿把它们各写了一遍
  //   （「剩余 3,870 / 6,604（59%）」大数字 + 「剩余 59%」条，两行说同一件事）。
  //   现在主进度条的值 = 绝对数、右侧 = 百分比，与副行完全同一文法（返工 P2）。
  const meters = [];
  if (head.bar) {
    const mainLabel = t.dailyQuota ? "每日额度" : t.percentMode ? "主窗口" : t.unit === "词元" ? "词元" : "积分";
    let mainSub = "";
    if (t.percentMode) {
      const primaryRow = rows.find((r) => (t.primaryWindow && r.displayName === t.primaryWindow) || r.isPrimary);
      mainSub = formatRowExpiry(primaryRow?.resetAt, { isWindow: true });
    } else if (t.dailyQuota) {
      const dailyRow = rows.find((r) => r.displayName === "每日积分" || /每日|今日/.test(r.name));
      mainSub = formatRowExpiry(dailyRow?.resetAt, { isWindow: true });
    } else {
      const expiringRows = rows.filter((r) => r.resetAt > 0);
      if (expiringRows.length > 1) {
        const now = Date.now();
        const earliest = expiringRows.find((r) => r.resetAt > now) || expiringRows[0];
        mainSub = formatRowExpiry(earliest?.resetAt, { prefix: "最近到期" });
      }
    }
    meters.push(meter({
      label: mainLabel,
      value: `${head.value} <span class="qmeter__pct">${fmtPercent(head.pct)}</span>`,
      pct: head.pct,
      tone: head.tone,
      sub: mainSub,
      main: true,
    }));
  }
  for (const row of rows) {
    if (seenLabels.has(row.displayName)) continue;
    seenLabels.add(row.displayName);
    if (meters.length >= 4) break;
    const view = quotaRowView(row);
    // 百分比轴的 value 本身就是「N%」，再挂一个百分比后缀就成了「100% 100%」。
    const showPct = view.bar && !row.q?.percent;
    const rowSub = formatRowExpiry(row.resetAt, { isWindow: isWindowRow(row) });
    meters.push(meter({
      label: view.label,
      value: `${esc(view.value)}${showPct ? ` <span class="qmeter__pct">${fmtPercent(view.pct)}</span>` : ""}`,
      // ★ 返工 P1-1：余额型行 pct 为 null → 不画条（不再出现红色 0% 细条）
      pct: view.pct,
      tone: view.tone,
      title: row.q?.note || rowSub,
      badge: row.isPrimary ? ` <span class="tag tag-primary">主口径</span>` : "",
      sub: rowSub,
    }));
  }
  const hiddenCount = rows.filter((row) => !seenLabels.has(row.displayName)).length;

  // 额度行的来源说明（包数等）压到第二行，不带日期（日期在套餐行）
  const sourceNotes = [];
  for (const row of rows) {
    const clean = noteWithoutDate(row.q?.note);
    if (clean && !sourceNotes.includes(clean)) sourceNotes.push(clean);
  }

  const planRows = planLines(item);
  const metaBits = [];
  if (planRows.length) metaBits.push(...planRows);
  if (sourceNotes.length) metaBits.push(...sourceNotes.map((n) => `<span class="qcard__src">${esc(n)}</span>`));

  // 没有主进度（说明型）：才用一行文字给结论
  const headline = head.bar
    ? ""
    : `<p class="qcard__headline ${head.tone === "danger" ? "is-bad" : head.tone === "warn" ? "is-warn" : ""}">${head.value}</p>`;

  return `<article class="qcard${head.tone === "danger" ? " qcard--crit" : ""}">
    <div class="qcard__head">${nameHtml}${plan}</div>
    ${headline}
    <div class="qcard__meters">
      ${meters.join("")}
      ${hiddenCount > 0 ? `<div class="qnote">另有 ${hiddenCount} 项额度未显示</div>` : ""}
    </div>
    ${metaBits.length ? `<div class="qcard__meta">${metaBits.join("")}</div>` : ""}
  </article>`;
}

// ════════════════════════════════════════════════════════════
// 渠道分组合计（**求和逻辑不变**，只换呈现）
// ════════════════════════════════════════════════════════════

/**
 * 一个渠道的合计口径。返回结构化数据：
 *   { headline: {text, pct, tone, label}, rows: [{label, value, note}], errors, noteOnly }
 *
 * ★ 2026-11-26：把原来的 familyCard 拆成「算」与「摆」两半。
 *   **所有求和代码逐字保留**（numeric / daily / balanceOnly / percent / errors 五类、
 *   museweb 特例、percent 的最紧窗口），只是最后不再直接拼 HTML。
 *   这样既有测试与口径单一来源护栏都不受影响。
 */
function familySummary(family, items) {
  if (family === "museweb") {
    const valid = items.filter((item) => !item.error && item.creditSummary?.displayKind === "museweb");
    let weeklyRemaining = null;
    let weeklyResetAt = null;
    let weeklyNote = null;
    let total = 0;
    let remaining = 0;
    let used = 0;
    let extraNote = "";
    for (const item of valid) {
      const detail = item.creditSummary.museweb;
      const pct = Number(detail.weekly?.remaining);
      if (Number.isFinite(pct)) weeklyRemaining = weeklyRemaining === null ? pct : Math.min(weeklyRemaining, pct);
      weeklyResetAt ||= detail.weekly?.resetAt || null;
      weeklyNote ||= detail.weekly?.note || null;
      const displayValue = Number(detail.extraTokens?.displayValue ?? detail.extraTokens?.remaining) || 0;
      const usedPercent = Number(detail.extraTokens?.usedPercent);
      total += displayValue;
      remaining += displayValue;
      used += Number.isFinite(usedPercent) ? displayValue * usedPercent / 100 : (Number(detail.extraTokens?.used) || 0);
      extraNote ||= detail.extraTokens?.note || "";
    }
    const summary = {
      displayKind: "museweb",
      museweb: {
        weekly: {
          used: weeklyRemaining === null ? null : 100 - weeklyRemaining,
          total: 100,
          remaining: weeklyRemaining,
          resetAt: weeklyResetAt,
          note: weeklyNote,
          percent: true,
        },
        extraTokens: { used, total, remaining, unit: "词元", note: extraNote },
      },
    };
    return {
      museweb: true,
      summary,
      headline: { text: weeklyRemaining === null ? "暂无额度数据" : `周剩余 ${fmtPercent(weeklyRemaining)}`, pct: weeklyRemaining === null ? null : weeklyRemaining, tone: toneOf(weeklyRemaining), bar: weeklyRemaining !== null },
      rows: [],
      errors: items.filter((item) => item.error).length,
    };
  }

  const rows = items.map((item) => ({ item, t: creditTotals(item) }));
  // 免密钥渠道（kilo-free / opencode-zen-free）返回的是**说明型**结果：
  // credits/quotas 都为空，只有 note。它不属于「仅余额」口径 —— 归进去会让
  // 卡片头算出「0 剩余（余额口径）」，把「上游没有额度接口」显示成「余额 0」。
  const noteOnly = rows.filter((r) => !r.item.error && r.item.noteOnly);
  const daily = rows.filter((r) => !r.item.error && !r.item.noteOnly && r.t.dailyQuota);
  const numeric = rows.filter((r) => !r.item.error && !r.item.noteOnly && r.t.hasTotal && r.t.hasTrueTotal !== false && !r.t.percentMode && !r.t.dailyQuota);
  const balanceOnly = rows.filter((r) => !r.item.error && !r.item.noteOnly && !r.t.percentMode && !r.t.dailyQuota && r.t.hasTrueTotal === false);
  const percent = rows.filter((r) => !r.item.error && !r.item.noteOnly && r.t.percentMode);
  const errors = rows.filter((r) => r.item.error).length;

  let sumRemain = 0;
  let sumTotal = 0;
  let sumUsed = 0;
  for (const r of numeric) {
    sumRemain += Number(r.t.remaining) || 0;
    sumTotal += Number(r.t.total) || 0;
    sumUsed += Number(r.t.used) || 0;
  }
  // 每日配额：日额与今日剩余分别求和，分母是「所有账号的日额之和」
  let dailyRemain = 0;
  let dailyQuota = 0;
  for (const r of daily) {
    const quota = Number(r.t.dailyQuota?.quota) || 0;
    dailyQuota += quota;
    dailyRemain += Math.max(0, Math.min(Number(r.t.remaining) || 0, quota));
  }
  let balanceSum = 0;
  for (const r of balanceOnly) balanceSum += Number(r.t.remaining) || 0;
  let minPct = null;
  for (const r of percent) {
    const pct = Math.max(0, Math.min(100, Number(r.t.remaining) || 0));
    minPct = minPct === null ? pct : Math.min(minPct, pct);
  }

  const parts = [];
  let headline = null;
  if (numeric.length > 0) {
    // ★ 返工 P2：钳到 0–100（余额回升时 sumRemain 可能大于 sumTotal）
    const rawPct = sumTotal > 0 ? (sumRemain / sumTotal) * 100 : 0;
    const pct = clampPct(rawPct) ?? 0;
    const isTokenUnit = numeric.every((r) => r.t.unit === "词元");
    const fmtSum = isTokenUnit ? fmtToken : fmtNumber;
    parts.push({
      label: isTokenUnit ? "词元合计" : "积分合计",
      value: `${fmtSum(sumRemain)} / ${fmtSum(sumTotal)}`,
      note: `剩余 ${fmtPercent(pct)}`,
    });
    headline = {
      text: `剩余 ${fmtPercent(pct)}`,
      pct,
      tone: toneOf(pct),
      bar: true,
      label: isTokenUnit ? "词元" : "积分",
      title: rawPct > 100 ? `原始比例 ${fmtPercent(rawPct)}（余额比总额度还高，已按 100% 显示）` : "",
    };
  }
  if (daily.length > 0) {
    const pct = clampPct(dailyQuota > 0 ? (dailyRemain / dailyQuota) * 100 : 0) ?? 0;
    parts.push({
      label: "每日配额合计",
      value: `${fmtNumber(dailyRemain)} / ${fmtNumber(dailyQuota)}`,
      note: `今日剩余 ${fmtPercent(pct)}`,
    });
    if (!headline) headline = { text: `剩余 ${fmtPercent(pct)}`, pct, tone: toneOf(pct), bar: true, label: "每日" };
  }
  if (balanceOnly.length > 0) {
    // 只有余额：给数字不给比例（画 100% 满格条会让人以为额度没消耗）
    // ★ UI-2 E5：其中「其实没读到」的那些不能跟着一起说「余额 0」——
    //   见 balanceKind 的注释（AutoClaw 是真的 0；CodeArts 是 HTTP 401 没读到；
    //   KimiCode 是上游没返回窗口数据）。这里只改**文案与主指标**，
    //   balanceSum / headline.pct 等一切数字口径原样不动。
    const failed = balanceOnly.filter((r) => balanceKind(r.item) === "failed").length;
    const nodata = balanceOnly.filter((r) => balanceKind(r.item) === "nodata").length;
    const read = balanceOnly.length - failed - nodata;
    const notes = [];
    if (read > 0) notes.push("上游只返回当前余额，没有总额度，算不出占比");
    if (failed > 0) notes.push(`${failed} 个账号查询失败（上游未读到余额）`);
    if (nodata > 0) notes.push(`${nodata} 个账号上游未返回额度数据`);
    parts.push({
      label: "余额合计",
      value: read > 0 ? `${fmtNumber(balanceSum)}` : "",
      note: notes.join("；"),
    });
    if (!headline) {
      if (read > 0) {
        headline = { text: `余额 ${fmtNumber(balanceSum)}`, pct: null, tone: "", bar: false, label: "余额" };
      } else if (failed > 0 && nodata === 0) {
        // 全是失败 → 与 MiniMax 那类同一口径（不进「查询失败」红点计数，
        // 因为后端没有把它们标成 error；这里只在分组头主指标上说清楚）
        headline = {
          text: "查询失败",
          pct: null,
          tone: "danger",
          bar: false,
          label: "",
          title: `${failed} 个账号的上游余额接口没有读到数据（原因见展开后的账号卡）`,
        };
      } else if (failed > 0) {
        headline = {
          text: `${failed} 个查询失败`,
          pct: null,
          tone: "warn",
          bar: false,
          label: "",
          title: "部分账号的上游余额接口没有读到数据（原因见展开后的账号卡）",
        };
      } else {
        headline = { text: "上游未返回额度", pct: null, tone: "", bar: false, label: "" };
      }
    }
  }
  if (percent.length > 0) {
    // 卡片头的百分比口径要带上「主窗口 + 全部窗口」，与单账号卡保持同一套信息量。
    const sample = percent[0].t;
    const wins = Array.isArray(sample.windows) ? sample.windows : [];
    const winSummary = wins.length
      ? wins.map((w) => {
          const wt = Number(w.total) || 100;
          const wu = Math.min(Math.max(0, Number(w.used) || 0), wt);
          return `${w.name} ${fmtPercent(((wt - wu) / wt) * 100)}`;
        }).join(" · ")
      : "";
    // ★ 返工 P2：「最紧 N%」是术语 → 「最低剩余 N%」，并给悬停解释
    const lowPct = fmtPercent(minPct ?? 0);
    const lowTitle = "所有账号、所有窗口里剩余比例最低的那个窗口";
    if (numeric.length > 0 || daily.length > 0 || balanceOnly.length > 0) {
      parts.push({
        label: "窗口口径",
        value: `最低剩余 ${lowPct}`,
        note: `另有 ${percent.length} 个按窗口口径的账号${winSummary ? ` · ${winSummary}` : ""}`,
      });
    } else {
      parts.push({ label: "窗口口径", value: `最低剩余 ${lowPct}`, note: winSummary });
      if (!headline) {
        headline = {
          text: `最低剩余 ${lowPct}`,
          pct: minPct ?? 0,
          tone: toneOf(minPct ?? 0),
          bar: true,
          label: "窗口",
          title: lowTitle,
        };
      }
    }
  }
  if (noteOnly.length > 0) {
    // 说明型账号：没有余额也没有分母，只把「为什么没有额度」说清楚（不打数字）
    parts.push({ label: "说明", value: "", note: noteOnly[0].item.note || "上游未提供余额接口" });
    if (!headline) headline = { text: "无额度接口", pct: null, tone: "", bar: false, label: "" };
  }
  if (numeric.length === 0 && daily.length === 0 && balanceOnly.length === 0 && percent.length === 0 && errors === 0 && noteOnly.length === 0) {
    parts.push({ label: "额度", value: "暂无数据", note: "" });
    if (!headline) headline = { text: "暂无数据", pct: null, tone: "", bar: false, label: "" };
  }
  if (!headline) {
    // ★ 返工 P2：全失败渠道的分组头原本是「查询失败」+ 右侧红点 ●N，信息重复。
    //   现在分组头**只留红点数字**（`headline.text` 空串 → 分组头不渲染主指标），
    //   失败数由 .qgroup__fail 一处表达；悬停给完整说明。
    headline = {
      text: "",
      pct: null,
      tone: "danger",
      bar: false,
      label: "",
      title: `${errors} 个账号查询失败，原因见展开后的账号卡`,
    };
  }

  return { museweb: false, summary: null, headline, rows: parts, errors, noteOnly: noteOnly.length };
}

// ════════════════════════════════════════════════════════════
// 渠道分组卡
// ════════════════════════════════════════════════════════════

function pager(family, itemCount, s) {
  const totalPages = Math.max(1, Math.ceil(itemCount / PER_PAGE));
  if (totalPages <= 1) return "";
  const curPage = Math.min(Math.max(1, s?.quotaPages?.[family] || 1), totalPages);
  return `<div class="pager">
    <button type="button" class="pg-btn" data-quota-page="${esc(family)}" data-quota-page-dir="prev" ${curPage <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
    <span class="pg-total">第 <span class="num">${curPage}</span> / ${totalPages} 页 · 共 <span class="num">${itemCount}</span> 个账号</span>
    <button type="button" class="pg-btn" data-quota-page="${esc(family)}" data-quota-page-dir="next" ${curPage >= totalPages ? "disabled" : ""} aria-label="下一页">下一页</button>
  </div>`;
}

/**
 * 渠道分组卡的内容区（展开态）。
 *
 * 规格（UI-1 第四节 D）：
 *   · 多账号渠道先给一行行「标签 — 数值」的合计（不放大数字）
 *   · 只有 1 个账号的渠道**不再重复**渠道级大数字，直接显示这个账号
 *   · 账号用卡片网格排
 */
function familyCard(family, items, s) {
  const sum = familySummary(family, items);
  const totalPages = Math.max(1, Math.ceil(items.length / PER_PAGE));
  const curPage = Math.min(Math.max(1, s?.quotaPages?.[family] || 1), totalPages);
  const pageItems = totalPages > 1 ? items.slice((curPage - 1) * PER_PAGE, curPage * PER_PAGE) : items;

  // 单账号渠道：合计与账号卡说的是同一件事，不再重复
  const showSummary = items.length > 1 && !sum.museweb;
  const summary = showSummary
    ? `<dl class="qsum">
        ${sum.rows.map((row) => `<div class="qsum__row">
          <dt class="qsum__k">${esc(row.label)}</dt>
          <dd class="qsum__v">
            ${row.value ? `<span class="qsum__val">${esc(row.value)}</span>` : ""}
            ${row.note ? `<span class="qnote">${esc(row.note)}</span>` : ""}
          </dd>
        </div>`).join("")}
        ${sum.errors ? `<div class="qsum__row is-bad">
          <dt class="qsum__k">查询失败</dt>
          <dd class="qsum__v"><span class="qsum__val">${sum.errors} 个账号</span><span class="qnote">错误原因见对应账号卡</span></dd>
        </div>` : ""}
      </dl>`
    : "";

  // museweb 的合计块仍是原来的双轴组件（weekly + 永久词元）
  const musewebBlock = sum.museweb && items.length > 1
    ? `<div class="qsum">${sum.summary ? museWebCreditBlock(sum.summary) : ""}
        ${sum.errors ? `<p class="qnote is-bad">${sum.errors} 个账号查询失败</p>` : ""}</div>`
    : "";

  // ★ UI-2 E2：同组内脱敏后同名的账号，在卡名后追加 id 尾 4 位
  //   （线上三张 MiniMax 失败卡标题都是「MiniMax」，用户对不上是哪一个）。
  //   只在**有重名**的组里加 —— 不重名时每个卡尾巴挂 id 是纯噪音。
  const nameCount = new Map();
  for (const item of pageItems) {
    const key = maskIdentifier(item.label || "未命名账号");
    nameCount.set(key, (nameCount.get(key) || 0) + 1);
  }
  const cardOf = (item) => {
    const key = maskIdentifier(item.label || "未命名账号");
    return accountLine(item, { duplicateName: (nameCount.get(key) || 0) > 1 });
  };

  return `${summary}${musewebBlock}
    <div class="qgrid">${pageItems.map(cardOf).join("")}</div>
    ${pager(family, items.length, s)}`;
}

// ════════════════════════════════════════════════════════════
// 顶部数据带
// ════════════════════════════════════════════════════════════

/** 顶部汇总口径（唯一实现，测试直接调它）。 */
export function aggregateQuotaItems(items) {
  return items.reduce((acc, item) => {
    if (item.error) {
      acc.errors += 1;
      return acc;
    }
    const t = creditTotals(item);
    // 说明型账号（免密钥渠道）：没有额度数字，不计入任何额度口径，
    // 否则会被当成「仅余额」把 aggregate 的余额汇总加上一个 0。
    if (item.noteOnly) {
      acc.noteAccounts += 1;
      return acc;
    }
    if (t.displayKind === "museweb") {
      acc.tokenOnly += Number(t.museweb?.extraTokens?.displayValue ?? t.museweb?.extraTokens?.remaining) || 0;
      const pct = Number(t.museweb?.weekly?.remaining);
      if (Number.isFinite(pct)) {
        const bounded = Math.max(0, Math.min(100, pct));
        acc.minPct = acc.minPct === null ? bounded : Math.min(acc.minPct, bounded);
        acc.percentAccounts += 1;
      }
      acc.tokenAccounts += 1;
    } else if (!t.percentMode && (t.unit === "词元" || t.unit === "tokens" || t.unit === "token")) {
      acc.tokenOnly += Number(t.remaining) || 0;
      acc.tokenAccounts += 1;
    } else if (t.dailyQuota) {
      const quota = Number(t.dailyQuota.quota) || 0;
      acc.remain += Math.max(0, Math.min(Number(t.remaining) || 0, quota));
      acc.total += quota;
      acc.accounts += 1;
      acc.dailyAccounts += 1;
    } else if (t.percentMode) {
      const pct = Math.max(0, Math.min(100, Number(t.remaining) || 0));
      acc.minPct = acc.minPct === null ? pct : Math.min(acc.minPct, pct);
      acc.percentAccounts += 1;
    } else if (t.hasTrueTotal !== false && t.hasTotal) {
      acc.remain += Number(t.remaining) || 0;
      acc.total += Number(t.total) || 0;
      acc.accounts += 1;
    } else {
      acc.balanceOnly += Number(t.remaining) || 0;
      acc.balanceAccounts += 1;
    }
    return acc;
  }, {
    remain: 0,
    total: 0,
    accounts: 0,
    minPct: null,
    percentAccounts: 0,
    balanceOnly: 0,
    balanceAccounts: 0,
    dailyAccounts: 0,
    tokenOnly: 0,
    tokenAccounts: 0,
    noteAccounts: 0,
    errors: 0,
  });
}

/**
 * 数据带的五格（纯函数，可测）。
 *
 * ── 文法（UI-1 第三节 6）
 *   上行标签 12px · 中行主值 22px/600 · 下行补充 12px。
 *   **主值不允许被截断** —— 组合值太长就拆：主值只放一个数或一个比例，
 *   绝对数、渠道数、口径说明全部放下行（旧实现把 `271242.23 / 326507 · 余…`
 *   塞进主值，1440 下被 ellipsis 截断）。
 *
 * 返回 [{key, label, value, sub, tone, title}]，value 为纯文本（不含 HTML）。
 */
export function quotaStripCells(items) {
  const list = Array.isArray(items) ? items : [];
  const families = [...new Set(list.map((item) => item.family))];
  const agg = aggregateQuotaItems(list);

  const remainCell = (() => {
    if (agg.total > 0) {
      // ★ 返工 P2：比例钳回 0–100（余额回升时 remain > total 会算出 150%）；
      //   原始比例放进 title，不丢信息。
      const rawPct = (agg.remain / agg.total) * 100;
      const pct = clampPct(rawPct) ?? 0;
      const extras = [];
      if (rawPct > 100) extras.push(`原始比例 ${fmtPercent(rawPct)}（余额比总额度还高，已按 100% 显示）`);
      if (agg.percentAccounts) extras.push(`最低剩余 ${fmtPercent(agg.minPct ?? 0)}`);
      if (agg.balanceAccounts) extras.push(`余额 ${fmtNumber(agg.balanceOnly)}`);
      if (agg.tokenAccounts) extras.push(`词元 ${fmtToken(agg.tokenOnly)}`);
      return {
        value: fmtPercent(pct),
        sub: `${fmtNumber(agg.remain)} / ${fmtNumber(agg.total)}`,
        title: extras.join(" · "),
        tone: "",
      };
    }
    if (agg.balanceAccounts > 0) {
      return {
        value: fmtNumber(agg.balanceOnly),
        sub: "仅余额口径，无总额度",
        title: `${agg.balanceAccounts} 个渠道只返回当前余额`,
        tone: "",
      };
    }
    if (agg.tokenAccounts > 0) {
      return {
        value: fmtToken(agg.tokenOnly),
        sub: "词元额度",
        title: "这些渠道只有 token 口径，没有积分余额",
        tone: "",
      };
    }
    if (agg.minPct !== null) {
      return {
        value: fmtPercent(agg.minPct),
        sub: `${agg.percentAccounts} 个按窗口口径`,
        title: "上游只提供比例，没有绝对量",
        tone: "",
      };
    }
    if (agg.accounts > 0) {
      return { value: fmtNumber(agg.remain), sub: "无总额度", title: "", tone: "" };
    }
    return {
      value: "—",
      sub: agg.errors >= list.length && list.length > 0 ? "全部查询失败" : agg.noteAccounts ? "免密钥渠道无额度接口" : "无额度数据",
      title: "",
      tone: "",
    };
  })();

  const channelsSub = agg.percentAccounts
    ? `${agg.percentAccounts} 个按窗口口径`
    : agg.balanceAccounts
      ? `${agg.balanceAccounts} 个仅余额`
      : agg.noteAccounts
        ? `${agg.noteAccounts} 个免密钥`
        : `积分口径`;

  return [
    { key: "accounts", label: "账号", value: String(list.length), sub: `${families.length} 个渠道`, tone: "is-primary" },
    {
      key: "remain",
      label: "剩余积分",
      value: remainCell.value,
      sub: remainCell.sub,
      title: remainCell.title,
      tone: remainCell.tone,
    },
    { key: "channels", label: "渠道", value: String(families.length), sub: channelsSub, tone: "strip__value--secondary" },
    {
      key: "failed",
      label: "查询失败",
      value: String(agg.errors),
      sub: agg.errors ? "需重试" : "全部成功",
      tone: agg.errors ? "strip__value--secondary is-bad" : "strip__value--secondary",
    },
    {
      key: "available",
      label: "可用账号",
      value: String(list.length - agg.errors),
      sub: agg.errors ? `${agg.errors} 个不可查询` : "全部可查询",
      tone: "strip__value--secondary",
    },
  ];
}

function dataStrip(items) {
  return `<div class="strip">
    ${quotaStripCells(items).map((cell) => `<div class="strip__cell">
      <div class="strip__label">${esc(cell.label)}</div>
      <div class="strip__value ${cell.tone}">${esc(cell.value)}</div>
      <div class="strip__sub"${cell.title || cell.sub ? ` title="${esc(cell.title || cell.sub)}"` : ""}>${esc(cell.sub)}</div>
    </div>`).join("")}
  </div>`;
}

// ════════════════════════════════════════════════════════════
// 「用量」区（积分 / Token 两栏，单位永不相加）
// ════════════════════════════════════════════════════════════

/** 区间选项：与调用记录页（logs.js 的 presetRange）**同一套语义**。 */
const CREDIT_RANGES = [
  ["today", "今天"],
  ["yesterday", "昨天"],
  ["7d", "近 7 天"],
  ["30d", "近 30 天"],
  ["all", "全部"],
];

/** 明细行的状态标记：余额回升 / 每日额度（悬停说明保留）。 */
function warnChip(row) {
  if (row.suspicious) {
    return `<span class="tag tag-warning" title="余额比当天首次查询时更高：可能是每日额度刷新、充值，或换了账号">余额回升</span>`;
  }
  if (row.dailyReset) {
    return `<span class="tag" title="该渠道每天刷新额度，零点后会回满">每日额度</span>`;
  }
  return "";
}

/**
 * 一栏（积分 / Token）的排行行。
 *
 * 文法：图标 · 显示名 · 状态 chip ／ 横条（∝ 占比，用本图分配到的分类色）· 数值 + 占比
 *        ／ 第二行（12px）= N 个账号合计 · 快照余额 a → b
 */
function usageRow(row, total, { fmt, tone }) {
  const share = total > 0 ? Math.round((Number(row.spent) / total) * 100) : 0;
  const colorTone = `tone-${tone}`;
  // ★ UI-1：**显示名**，而不是 internal 代号。
  //   /api/credit-stats 的 label 来自 providerMeta(row.family)，而 family
  //   （autoclaw / zcode / codebuddy）并不是 provider id —— 查不到就原样返回
  //   内部代号，于是图例写 autoclaw、下面的分组卡写 AutoClaw，同一渠道两个名字。
  //   familyMeta 是家族显示名的唯一出口，这里以它为准。
  const label = familyMeta(row.family).label || row.label || row.family;
  const meta = [];
  if (row.accountCount > 1) meta.push(`${row.accountCount} 个账号合计`);
  if (row.first !== null && row.first !== undefined) {
    // ★ 返工 P2：这里读的是**积分快照**的首末余额，而分组头读的是实时额度查询。
    //   两者对 AutoClaw 会给出不同数字（快照 57,242→12,419，实时 0），
    //   用户会以为其中一个是错的。文案改成「快照余额」并加悬停说明，
    //   口径不变（仍是快照差分）。
    meta.push(`快照余额 ${fmtNumber(row.first)} → ${fmtNumber(row.latest)}`);
  }
  return `<div class="use-row">
    <div class="use-row__head">
      ${channelLogo(row.family, 16)}
      <span class="use-row__name" title="${esc(label)}">${esc(label)}</span>
      ${warnChip(row)}
    </div>
    <div class="use-row__barline">
      <span class="use-row__track" aria-hidden="true">
        <span class="use-row__fill ${colorTone}" style="width:${Math.max(share, 1)}%"></span>
      </span>
      <span class="use-row__num">
        <span class="use-row__val">${esc(fmt(row.spent))}</span>
        <span class="use-row__share">${fmtPercent(share)}</span>
      </span>
    </div>
    ${meta.length ? `<div class="qnote use-row__meta"${row.first !== null && row.first !== undefined ? ' title="按上次快照计算；实时余额见下方渠道分组"' : ""}>${esc(meta.join(" · "))}</div>` : ""}
  </div>`;
}

/**
 * 一栏的完整块。
 *
 * 圆环：**只在这一栏 ≥ 3 个渠道时**才画，且不超过 140px ——
 * 旧实现对单个渠道也画了一个 100% 的蓝色圆环，把一个数说成了「占比」。
 */
function usageColumn({
  title, unitWord, rows, total, fmt, rangeNote,
}) {
  const hasRows = rows.length > 0;
  // ★ 返工 P1-2：**图内消撞**。排行行与圆环算同一张图，色档按渠道在本栏的
  //   首次出现顺序分配（起点 = familyColorIndex）。22 个渠道对 10 档必然撞，
  //   图内唯一性优先；无撞车时同一渠道仍是同一个颜色。
  const tones = allocateFamilyTones(rows.map((row) => row.family));
  const ring = hasRows && rows.length >= 3
    ? `<div class="use-ring">${pieChart(rows, (row) => row.label || row.family, {
        field: "spent", size: 128, thickness: 26,
        unit: { center: "", suffix: ` ${unitWord}` },
        colorOf: (row) => tones.get(String(row.family)) ?? familyColorIndex(row.family),
        legend: false,
        // 中心：占比最大的渠道的**显示名** + 它的占比（不是内部代号）
        centerTop: familyMeta(rows[0].family).label || rows[0].family,
        centerBottom: fmtPercent(Math.round((rows[0].spent / total) * 100)),
      })}</div>`
    : "";

  const body = hasRows
    ? `<div class="use-list">${rows.map((row) => usageRow(row, total, { fmt, tone: tones.get(String(row.family)) ?? familyColorIndex(row.family) })).join("")}</div>`
    : `<p class="qnote">${esc(rangeNote)}</p>`;

  return `<section class="use-col">
    <header class="use-col__head">
      <div class="use-col__titles">
        <h3 class="use-col__title">${esc(title)}</h3>
        <p class="use-col__unit">单位：${esc(unitWord)}</p>
      </div>
      <div class="use-col__total">
        <span class="use-col__sum">${esc(fmt(total))}</span>
        <span class="use-col__sumunit">${esc(unitWord)} · ${rows.length} 个渠道</span>
      </div>
    </header>
    ${ring}
    ${body}
  </section>`;
}

/**
 * 用量卡（原「积分消耗」卡）。
 *
 * ── ★ 积分与 token 分两栏（2026-11-20 一稿的错误）
 *   两类渠道的单位不同：有余额口径的渠道，消耗是**积分**；只有 token 的渠道，
 *   消耗是**token 数**。把两者相加得到的数既不表示积分也不表示 tokens。
 *   现在左右两栏、两个总量，各自独立。
 *
 * ── 三种「没图」的状态必须分开显示（不能都写成 0）
 *   ① 还没有任何数据（没打开过额度页 → 快照未建立）
 *   ② 有数据但确实没消耗（余额没变）
 *   ③ 查询失败
 */
function usageCard(s) {
  const stats = s.creditStats;
  const rangeLabel = CREDIT_RANGES.find(([k]) => k === s.creditRange)?.[1] || "今天";
  const rangeSelect = `<select class="input input--auto" data-credit-range aria-label="统计区间">${CREDIT_RANGES
    .map(([key, label]) => `<option value="${esc(key)}" ${s.creditRange === key ? "selected" : ""}>${esc(label)}</option>`)
    .join("")}</select>`;

  const head = `<header class="card__head">
    <div class="card__titles">
      <div class="card__title">用量</div>
      <div class="card__desc">按余额差算出的消耗，按渠道排行；积分与 token 单位不同，分开统计、永不相加。</div>
    </div>
    <div class="card__actions">${rangeSelect}</div>
  </header>`;

  const body = (() => {
    if (s.creditLoading && !stats) {
      return `<div class="card__body"><div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div></div>`;
    }
    if (s.creditError) {
      return `<div class="card__body">
        <div class="qnote is-bad">统计读取失败：${esc(s.creditError)}</div>
        <button class="btn btn--sm btn--ghost" type="button" data-credit-reload>${icon("refresh", 14)} 重试</button>
      </div>`;
    }
    if (!stats) {
      return `<div class="card__body"><p class="qnote">正在读取统计…</p></div>`;
    }
    // ③ 查询失败 / ① 还没有任何数据 / ② 有数据但确实没消耗 —— 三种分开
    if (!stats.hasData) {
      if (Number(stats.daysWithData) > 0) {
        return `<div class="card__body"><p class="qnote">${esc(rangeLabel)}有快照但余额没有变化，所以消耗为 0（不是统计坏了）。</p></div>`;
      }
      return `<div class="card__body">
        <div class="empty">
          <div class="empty__icon" aria-hidden="true">${icon("activity", 22)}</div>
          <div class="empty__title">${esc(rangeLabel)}还没有消耗记录</div>
          <div class="empty__text">消耗靠余额快照的差值算出来，所以要先有两次快照：点「刷新全部」或过一会儿再回来看，数据就会出现。${stats.lastDay ? `最近有数据的一天：${esc(stats.lastDay)}。` : ""}</div>
        </div>
      </div>`;
    }

    const creditRows = stats.credits?.rows || [];
    const tokenRows = stats.tokens?.rows || [];
    const creditTotal = Number(stats.credits?.total) || 0;
    const tokenTotal = Number(stats.tokens?.total) || 0;

    const columns = [];
    if (creditRows.length) {
      columns.push(usageColumn({
        title: "积分消耗",
        unitWord: "积分",
        rows: creditRows,
        total: creditTotal,
        fmt: fmtNumber,
        rangeNote: "这段时间没有积分口径的消耗。",
      }));
    }
    if (tokenRows.length) {
      columns.push(usageColumn({
        title: "Token 消耗",
        unitWord: "token",
        rows: tokenRows,
        total: tokenTotal,
        fmt: fmtToken,
        rangeNote: "这段时间没有只按 token 计的渠道。",
      }));
    }

    const notes = [];
    if (stats.suspiciousFamilies > 0) notes.push(`${stats.suspiciousFamilies} 个渠道余额回升（可能每日刷新/充值），已按 0 计`);
    if (stats.firstDay) notes.push(`数据从 ${stats.firstDay} 起`);
    // ★ 快照法的固有盲区，必须说出来：用户可能对不上上游面板的数字
    notes.push("当天首次查询之前的消耗不计入");

    return `<div class="card__body">
      <div class="use-grid use-grid--${columns.length}">${columns.join("")}</div>
      <p class="qnote use-notes">${icon("info", 14)}<span>${notes.map(esc).join(" · ")}</span></p>
    </div>`;
  })();

  return `<section class="card" data-credit-stats>${head}${body}</section>`;
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

function view() {
  if (state.loading && state.quotas.length === 0) {
    return `<div class="page">
      <div class="card"><div class="card__body">
        ${[0, 1, 2, 3].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}
      </div></div>
    </div>`;
  }
  if (state.error && state.quotas.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">积分数据加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }
  const families = [...new Set(state.quotas.map((item) => item.family))];
  const filtered = state.source === "all" ? state.quotas : state.quotas.filter((item) => item.family === state.source);
  // 按渠道归组，**一页全展示**：22 个渠道一页完全放得下，还有折叠按钮兜底，不分页。
  const groups = new Map();
  for (const item of filtered) {
    if (!groups.has(item.family)) groups.set(item.family, []);
    groups.get(item.family).push(item);
  }
  const sourceOptions = [
    `<option value="all">全部来源（${state.quotas.length}）</option>`,
    ...families.map((family) => {
      const meta = familyMeta(family);
      const count = state.quotas.filter((item) => item.family === family).length;
      return `<option value="${esc(family)}" ${state.source === family ? "selected" : ""}>${esc(meta.label)}（${count}）</option>`;
    }),
  ].join("");

  const firstFamily = groups.keys().next().value;
  const groupCards = [...groups.entries()].map(([family, items]) => {
    const meta = familyMeta(family);
    // collapsed 为 null = 首屏态：只展开第一个分组。
    // 609 个账号的额度卡全展开实测 13866px（15 屏），只展开首组保证首屏有内容且不无限长。
    const isCollapsed = state.collapsed === null || state.collapsed === undefined
      ? family !== firstFamily
      : Boolean(state.collapsed?.[family]);
    const sum = familySummary(family, items);
    const hasMetricText = Boolean(sum.headline.text);
    const metricBar = sum.headline.bar && Number.isFinite(Number(sum.headline.pct))
      ? `<span class="qgroup__bar"><span class="qgroup__fill ${sum.headline.tone}" style="width:${clampPct(sum.headline.pct).toFixed(1)}%"></span></span>`
      : "";
    const metric = hasMetricText || metricBar
      ? `<span class="qgroup__metric"${sum.headline.title ? ` title="${esc(sum.headline.title)}"` : ""}>
          ${hasMetricText ? `<span class="qgroup__value">${esc(sum.headline.text)}</span>` : ""}
          ${metricBar}
        </span>`
      : "";
    return `<section class="card quota-group${isCollapsed ? " is-collapsed" : ""}" data-quota-group="${esc(family)}">
      <header class="card__head quota-group__head qgroup__head" data-quota-collapse="${esc(family)}">
        ${channelLogo(family, 18)}
        <button type="button" class="quota-group__toggle" aria-expanded="${isCollapsed ? "false" : "true"}">
          <span class="qgroup__name">${esc(meta.label)}</span>
          <span class="qgroup__count">${items.length} 个账号</span>
        </button>
        ${metric}
        ${sum.errors ? `<span class="qgroup__fail" title="${sum.errors} 个账号查询失败"><span class="qgroup__dot" aria-hidden="true"></span>${sum.errors}</span>` : ""}
        <span class="quota-group__chevron" aria-hidden="true">${icon(isCollapsed ? "chevronRight" : "chevronDown", 16)}</span>
      </header>
      <div class="card__body" ${isCollapsed ? "hidden" : ""}>
        ${familyCard(family, items, state)}
      </div>
    </section>`;
  }).join("");

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">额度</h1>
      <p class="page-head__desc">按渠道合并展示积分、套餐与额度窗口</p>
    </div>
    <div class="page-head__actions">
      <button class="btn btn--md btn--ghost" type="button" data-act="refresh-quotas">${icon("refresh", 14)} 刷新全部</button>
    </div>
  </header>

  ${dataStrip(filtered)}

  ${usageCard(state)}

  <div class="bar">
    <label class="qnote" for="quota-source">来源</label>
    <select id="quota-source" class="input input--auto">${sourceOptions}</select>
  </div>

  ${filtered.length === 0
    ? `<section class="card"><div class="card__body">
        <div class="empty">
          <div class="empty__icon" aria-hidden="true">${icon("database", 22)}</div>
          <div class="empty__title">该来源暂无账号</div>
          <div class="empty__text">切换来源或添加账号后，这里会显示积分、套餐与额度窗口。</div>
        </div>
      </div></section>`
    : groupCards}
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

async function load() {
  try {
    const data = await apiGet("/api/quotas");
    state.quotas = data?.quotas || [];
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    toast.error(errorMessage(err));
  }
}

/**
 * 拉积分消耗统计（2026-11-20）。
 *
 * ── 为什么不和 /api/quotas 放同一个 Promise.all
 *   /api/quotas 是逐账号打上游（线上实测 1.5–4.3s），而 /api/credit-stats
 *   只读本地按天文件（毫秒级）。绑在一起会让快接口陪慢接口等。
 *   所以统计单独跑、回来再重绘一次。
 *
 * ── 抓快照的时机
 *   /api/quotas 完成后后端才会写入今天的快照（quota-service 的 recordCreditSnapshot）。
 *   所以统计必须在额度查询**之后**拉，否则「刚刷新的额度」还没进统计。
 */
async function loadCreditStats() {
  if (state.creditLoading) return;
  state.creditLoading = true;
  try {
    const data = await apiGet(`/api/credit-stats?range=${encodeURIComponent(state.creditRange)}`);
    state.creditStats = data || null;
    state.creditError = null;
  } catch (err) {
    // 统计失败不该让额度页报错 —— 额度本身仍是可用的
    state.creditError = errorMessage(err);
  } finally {
    state.creditLoading = false;
    paint();
  }
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "额度",
  subtitle: "按渠道合并展示积分、套餐与额度窗口",
  eyebrow: "QUOTAS",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    /**
     * ★ 2026-11-21：选择器补 [data-credit-reload]。
     * 积分消耗卡的错误态有「重试」按钮（data-credit-reload），但它的分派分支
     * 写在下面 —— 而这里的 closest 没列它，`el` 恒为 null 直接 return，
     * 那条分支**永不可达**。用户点重试毫无反应。
     */
    const el = e.target.closest("[data-act], [data-quota-collapse], [data-quota-page], [data-credit-reload]");
    if (!el) return;
    if (el.dataset.act === "reload") { await load(); paint(); return; }
    if (el.dataset.act === "refresh-quotas") {
      el.disabled = true;
      el.innerHTML = `${icon("refresh", 14)} 刷新中…`;
      await load();
      paint();
      // ★ 额度查询完成后后端才写入今天的最新快照 → 统计必须在这之后重拉，
      //   否则用量区仍是刷新前那一刻的余额。
      loadCreditStats();
      // paint 重建了 DOM，原按钮已不在；无需恢复
      return;
    }
    if (el.dataset.creditReload !== undefined) {
      state.creditError = null;
      paint();
      await loadCreditStats();
      return;
    }
    if (el.dataset.quotaCollapse) {
      const family = el.dataset.quotaCollapse;
      // collapsed 为 null 表示「只展开首组」，点任意组头时先物化成显式集合
      // （除首组外全部折叠），再 toggle 目标组，否则点首组会变成全折叠。
      const groupKeys = [...container.querySelectorAll("[data-quota-collapse]")].map((b) => b.dataset.quotaCollapse);
      const first = groupKeys[0];
      const base = state.collapsed && typeof state.collapsed === "object"
        ? { ...state.collapsed }
        : Object.fromEntries(groupKeys.filter((g) => g !== first).map((g) => [g, true]));
      base[family] = !base[family];
      state.collapsed = base;
      paint();
      return;
    }
    if (el.dataset.quotaPage) {
      const family = el.dataset.quotaPage;
      const dir = el.dataset.quotaPageDir;
      const cur = state.quotaPages?.[family] || 1;
      const next = Math.max(1, cur + (dir === "next" ? 1 : -1));
      state.quotaPages = { ...(state.quotaPages || {}), [family]: next };
      paint();
      return;
    }
  }, sig);

  target.addEventListener("change", (e) => {
    // ★ 2026-11-20：用量区的区间切换（与调用记录页同一套 preset）
    if (e.target.hasAttribute?.("data-credit-range")) {
      state.creditRange = e.target.value || "today";
      state.creditStats = null;      // 切换区间时先清空，避免短暂显示旧区间的数字
      state.creditError = null;
      paint();
      loadCreditStats();
      return;
    }
    if (e.target.id !== "quota-source") return;
    // 换来源时重置页码，否则会停在上一来源的第 N 页而在新来源里显示空
    state.source = e.target.value || "all";
    state.quotaPages = {};
    paint();
  }, sig);

  /**
   * 初次加载顺序（2026-11-20）：
   *   ① load()           —— 逐账号查额度（慢，1.5–4.3s），它同时会在后端写入今天的快照
   *   ② loadCreditStats() —— 读本地按天文件（快），必须在 ① 之后才能看到刚写入的快照
   * 反过来先拉统计，第一天会永远显示「还没有数据」。
   */
  await load();
  paint();
  await loadCreditStats();
}

export function destroy() {
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
