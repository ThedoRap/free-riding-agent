import { esc } from "./dom.js";
import { icon, platformIcon, PLATFORM_META, PROVIDER_META, FAMILY_META } from "./icons.js";
import { groupQuotaRows } from "./quota-group.js";

/**
 * ui.js — 展示层小工具（纯函数，返回 HTML 字符串）。
 */

export { PLATFORM_META, PROVIDER_META, FAMILY_META };

export function familyMeta(id) {
  return FAMILY_META[id] || { label: id, short: id, tone: "cb" };
}

/**
 * 校验失败时把用户送到出错的字段，而不是只弹一条 toast。
 *
 * ★ 2026-11-23 新增。此前各页的必填校验一律 `toast.error("请填写 X"); return;`——
 *   表单有十来个字段、页面还滚在下方时，用户看到「请填写渠道名」却不知道该往哪看，
 *   只能自己从头扫一遍找那个空框。这里统一成：标红 + 滚到可见 + 聚焦。
 *
 * 用法：`return flagField("#ch-name");`（返回 false 便于 `if (!ok) return;`）
 *
 * @param   {Element|string|null} target 元素或 CSS 选择器
 * @returns {false} 恒为 false，方便写成 if (!flagField(...)) return;
 */
export function flagField(target) {
  const el = typeof target === "string"
    ? document.querySelector(target)
    : target;
  if (!el) return false;
  el.classList.add("is-invalid");
  el.setAttribute("aria-invalid", "true");
  try {
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  } catch {
    el.scrollIntoView();
  }
  // focus 会顺带把光标放进框里 —— 用户直接接着打字，不用再点一次
  el.focus({ preventScroll: true });
  // 用户一开始编辑就撤掉红框，否则「已经改了还红着」比不标更误导
  const clear = () => {
    el.classList.remove("is-invalid");
    el.removeAttribute("aria-invalid");
    el.removeEventListener("input", clear);
    el.removeEventListener("change", clear);
  };
  el.addEventListener("input", clear);
  el.addEventListener("change", clear);
  return false;
}

/**
 * 必填标记。**唯一实现**：各页 fieldRow 的 required 分支都必须调它。
 *
 * ★ 2026-11-23（审查 P1）：上一版我把同一段 `<span class="field-required">*</span>`
 *   在 apikeys / accounts / groups 三个 fieldRow 里各手写了一遍，同时又在
 *   本文件导出了一个没人调用的 requiredMark() —— 死代码与三份复制并存。
 *   改一处漏两处只是时间问题，这正是本仓反复踩过的「同一个显示两份算法」。
 *   现在统一：所有页面从这里取。
 */
export function requiredMark() {
  // ★ UI-3a：星号改为 CSS 伪元素（`.field-required::before`），span 本身不带文本节点。
  //   原因：布局体检把「宽度 < 24px 的文本叶子」记为过小元素，一个 `*` 只有 6px，
  //   三个调用页（账号 / Key 管理 / 分组）每页都因此挂一条。伪元素不产生元素节点，
  //   视觉与语义（title="必填"、aria-hidden）完全不变。
  return `<span class="field-required" title="必填" aria-hidden="true"></span>`;
}


export function providerMeta(id) {
  return PROVIDER_META[id] || { label: id, short: id, tone: "cn" };
}

export function platformMeta(id) {
  return PLATFORM_META[id] || { label: id, short: id, tone: "cloudflare" };
}

export function formatUptime(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  if (s < 60) return `${s} 秒`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `${days} 天 ${hours % 24} 小时`;
}

export function formatDateTime(value) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function percent(used, total) {
  const u = Number(used) || 0;
  const t = Number(total) || 0;
  if (t <= 0) return 0;
  return Math.max(0, Math.min(100, (u / t) * 100));
}

/**
 * 积分口径与进度条的统一实现（账号页 / 积分页共用同一份，避免两页各写一套后走样）。
 *
 * 口径：一律以「剩余积分」为主数字，进度条长度 = 剩余比例（越短越危险）。
 * 后端 quota-service.summarizeQuota 已把各渠道的额度归一到这个口径并给出
 * creditSummary；前端只做展示，不再自己推导，保证两个页面数字必然一致。
 */

/**
 * 数字展示（**唯一实现**）：千分位 + 最多两位小数（末尾 0 去掉）。
 *
 * ★ 2026-11-26（UI-1 设计基座）：全站数字只有这一种写法。
 *   旧实现 `String(292663.62)` / `292.7k` 两种写法并存，同一个数在页面上
 *   出现两次却长得不一样 —— 用户会以为它们是不同的数。
 *   规则：整数部分千分位；小数最多两位、去掉末尾 0；非有限值回退 "—"。
 */
export function fmtNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  // ★ 2026-11-26（返工 P2）：|n| ≥ 1e15 时 `Math.round(n*100)/100` 与 toFixed 都会
  //   丢精度（1e21 → "999,999,999,999,999,868,928"）。那种量级页面用不到，
  //   宁可原样给科学计数法，也不要给出一个**错的**千分位串。
  if (Math.abs(n) >= 1e15) return String(n);
  const rounded = Math.round(n * 100) / 100;
  // -0 → 0（否则会渲染成 "-0"）
  const fixed = (Object.is(rounded, -0) ? 0 : rounded)
    .toFixed(2)
    .replace(/\.00$/, "")
    .replace(/\.(\d)0$/, ".$1");
  const negative = fixed.startsWith("-");
  const body = negative ? fixed.slice(1) : fixed;
  const [integer, fraction] = body.split(".");
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${fraction ? `.${fraction}` : ""}`;
}

/** 积分：与 fmtNumber 同源（保留名字是因为调用方多）。 */
export function fmtCredit(value) {
  return fmtNumber(value);
}

/** 百分比：一律取整（同一页面里不再出现 12.4% / 12% 混写）。 */
export function fmtPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return `${Math.round(n)}%`;
}

/**
 * Token 量级：大数用中文单位（2.26 亿 / 3,850 万），其余走 fmtNumber。
 * 只允许用在 token 这类量级；积分不缩写（积分要能对上上游面板）。
 */
export function fmtToken(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 100_000_000) return `${fmtNumber(n / 100_000_000)} 亿`;
  if (abs >= 10_000) return `${fmtNumber(n / 10_000)} 万`;
  return fmtNumber(n);
}

/**
 * 全角数字 → 半角（**只动数字**，其它字符原样）。
 *
 * ★ 2026-11-26（UI-2 E1）：`maskIdentifier("１３８００１３８０００")` 之前原样返回。
 *   原因：脱敏的所有正则都只认 ASCII `0-9`，而线上确实有账号备注名是中文输入法
 *   打出来的全角数字（手机号 / 账号 ID）。这些标签此前**没有任何掩码**，
 *   整串号码直接印在账号页与额度卡上。
 *   只在脱敏入口做归一（输出用半角），不改上游数据本身，也不碰其它字符
 *   （中文、全角字母、全角标点都保持原样）。
 */
function foldFullWidthDigits(text) {
  return text.replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 48));
}

/**
 * 账号标识脱敏（**全站唯一实现**）。
 *
 * 规则（UI-1 任务书第三节 + 返工 P0-1）：
 *   · 邮箱            qy@ooo.ren      → qy***@ooo.ren
 *   · 纯手机号        15718253365     → 157****3365（+86 / 86 前缀一并吃掉）
 *   · ≥12 位字母数字串 eBt503821613    → eBt5…3613
 *   · **兜底：任何 ≥7 位的连续数字串** → 前 3 + **** + 后 4
 *     —— 不管前后缀、不管是否夹在中文里、不管国别区号。
 *     这一条是返工 P0-1 的修复：线上真实标签 `用户42535307773`、
 *     `85262015393`（+852 香港号）、`用户85262015393` 之前全部原样裸露，
 *     因为手机号正则只认「大陆 1 开头 11 位」。现在长数字串一律脱敏，
 *     手机号规则只是更早命中、给出更精确的掩码形状。
 *     数字之间单个 `-` / 空格视为同一串（`852-62015393` → `852****9393`）。
 *   · 没有长数字串的备注名（含中文 / 普通词语 / ≤6 位短号）原样显示。
 *   · 全角数字先归一成半角再匹配（UI-2 E1），输出按归一后的半角写。
 *
 * 只做展示，不改变原值；空值回退到占位名。
 */
export function maskIdentifier(value, { empty = "未命名账号" } = {}) {
  const raw = foldFullWidthDigits(String(value ?? "").trim());
  if (!raw) return empty;
  const email = /^([^\s@]+)@([^\s@]+(?:\.[^\s@]+)+)$/.exec(raw);
  if (email) {
    const local = email[1];
    const keep = local.length <= 1 ? local : local.slice(0, 2);
    return `${keep}***@${email[2]}`;
  }
  const phone = /^(?:\+?86)?(1\d{10})$/.exec(raw);
  if (phone) return `${phone[1].slice(0, 3)}****${phone[1].slice(7)}`;
  // 纯数字（允许夹单个 - / 空格 / 开头 +）：先走数字串脱敏，别掉进下面的
  // 「≥12 位字母数字串」分支 —— 那个分支会把 `852-62015393` 变成 `852-…5393`
  // （保留了一个分隔符、丢掉了号码主体）。
  if (/^\+?\d[\d\s-]*$/.test(raw)) return maskLongDigitRun(raw);
  // 纯字母数字 / 下划线 / 连字符且 ≥12 位：视为系统生成的账号标识
  if (/^[A-Za-z0-9_-]{12,}$/.test(raw)) {
    return `${raw.slice(0, 4)}…${raw.slice(-4)}`;
  }
  return maskLongDigitRun(raw);
}

/**
 * 兜底：把标识里**每一段 ≥7 位的连续数字**（允许数字间出现单个 `-` / 空格）
 * 换成 `前3****后4`，保留前后缀原样。
 *
 * 为什么是「每一段」而不是「整个字符串」：`用户42535307773` 必须保留「用户」这个
 * 上下文（否则卡片名全变成 `425****7773`，同渠道多个号分不出来）。
 * 为什么阈值是 7：真实备注名里出现 7 位以上的纯数字基本都是手机号 / 账号 ID；
 * 而「工作号 1」「第 3 批」这类短号不会被误伤。
 */
function maskLongDigitRun(text) {
  // 数字串允许中间夹单个 - 或空格（852-62015393 / 852 6201 5393），
  // 但不允许跨过其它字符（否则「1 个 2 个 3」会被当成一串）。
  // 开头的 `+` 也算这一串的一部分（`+85262015393` 不能留下孤零零的 `+`）。
  return text.replace(/\+?\d(?:[-\s]?\d){6,}/g, (whole) => {
    let digits = whole.replace(/[^0-9]/g, "");
    // `86` 国别码 + 11 位大陆号 → 去掉国别码，掩码形状与纯手机号一致
    if (digits.length === 13 && digits.startsWith("86")) digits = digits.slice(2);
    if (digits.length < 7) return whole;
    return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  });
}

/**
 * 订阅地址脱敏（UI-3a B4）。
 *
 * Clash 订阅地址里通常带 token（`?token=…` 或 `/sub/<token>`），而中继页会在
 * 屏幕上直接渲染整条地址 —— 用户分享截图 / 录屏时就把自己的机场凭据送出去了。
 * 这里只做**展示层**脱敏：保留前 4 位 + `…`，让用户还能认出是哪一条订阅。
 *
 * 覆盖两种形态（任务书点名的两种）：
 *   · 查询参数：`?token=abcd1234`、`&access_token=…`、`?key=…` 等敏感键
 *     → 值显示成 `abcd…`
 *   · 路径段：`/sub/<token>`、`/subscribe/<token>`、`/clash/<token>`
 *     → 该段显示成前 4 位 + `…`
 *
 * 不认识的一律原样返回（不做模糊猜测）：脱敏只针对**命名明确**的凭据位。
 * 纯函数，不读全局，不做网络请求。
 *
 * @param {string} url
 * @returns {string}
 */
export function maskSubscriptionUrl(url) {
  const raw = String(url ?? "");
  if (!raw) return "";
  const SENSITIVE_KEYS = /^(?:token|access_token|auth|authorization|key|apikey|api_key|ticket|secret|password|passwd|pwd|uuid|sid)$/i;
  const maskValue = (value) => {
    const v = String(value ?? "");
    if (!v) return v;
    if (v.length <= 4) return "••••";
    return `${v.slice(0, 4)}…`;
  };
  // ① userinfo：`https://user:pass@host/…`。用户名保留（它常是订阅站给的账号名，
  //    能帮用户认出是哪条订阅，本身不是凭据），密码整段 `••••`
  //    （凭据本体，任何长度都不显示）。只处理 scheme 之后的 userinfo，
  //    避免误伤路径里出现的 `@`。
  let out = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@]*)@/i, (whole, scheme, userinfo) => {
    const at = userinfo.lastIndexOf(":");
    if (at < 0) return whole;              // 只有用户名、没有密码 → 不是凭据对，原样
    return `${scheme}${userinfo.slice(0, at)}:**••••@`;
  });
  // ② 查询参数（含 fragment 里的 query，按 ? & 分隔统一处理）
  out = out.replace(/([?&])([^=&#]+)=([^&#]*)/g, (whole, sep, name, value) => {
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* 编码异常时按原文判断 */ }
    if (!SENSITIVE_KEYS.test(decoded)) return whole;
    return `${sep}${name}=${maskValue(value)}`;
  });
  // ③ 路径段：/sub/<token>、/subscribe/<token>、/clash/<token>
  out = out.replace(/\/(sub(?:scribe)?|clash)\/([^/?#]+)/gi, (whole, seg, token) => {
    // 已经脱敏过的段（不带 … 时是原始 token）不重复处理；`…` 是幂等标记
    if (token.includes("…") || token === "••••") return whole;
    return `/${seg}/${maskValue(token)}`;
  });
  return out;
}

/**
 * URL 折行（UI-3a C3）：转义后只在 `/` 之后插 `<wbr>`。
 *
 * 设置页的 Base URL 此前用 `word-break: break-all`，于是 `…:8790/v1` 被拆成
 * `…:879` / `0/v1` —— 数字中间断开，复制/核对都容易错。这里只给斜杠处一个
 * 可选断点，**不在数字或单词内部断**（CSS 侧配 `word-break: normal`）。
 *
 * @param {string} value
 * @returns {string} 已转义并带 `<wbr>` 的 HTML 片段
 */
export function urlBreakHtml(value) {
  // 不在协议头 `://` 内部插断点（`http:/` / `/` 断成两行读起来像打错了），
  // 只在真正的路径分隔处给可选断点。
  return esc(String(value ?? "")).replace(/\//g, (slash, offset, whole) => {
    const prev = whole[offset - 1];
    return prev === "/" || prev === ":" ? slash : "/<wbr>";
  });
}

/**
 * 渠道分类色的**起点档位**（0..9）。
 *
 * 同一个渠道在积分排行、token 排行、圆环图里必须同色，否则用户无法把图例
 * 和明细对应起来。常见渠道给固定锚点，其余用稳定哈希兜底（不依赖数组顺序）。
 *
 * ★ 2026-11-26（返工 P1-2）：色板从 8 档扩到 10 档，且**同图内不再直接用这个值
 *   上色** —— 22 个渠道对 10 档仍然会撞（鸽笼原理）。真正上色走
 *   `allocateFamilyTones()`：以这里的值作起点，在同一张图内按出现顺序消撞。
 */
const FAMILY_COLOR_ANCHORS = {
  codebuddy: 0,
  zcode: 1,
  trae: 2,
  qoder: 3,
  catpaw: 4,
  xiaohuanxiong: 5,
  loomy: 6,
  minimax: 7,
  autoclaw: 8,
  opendesign: 9,
};

/** 色板档数（与 app.css 的 .tone-0 … .tone-9 一一对应）。 */
export const FAMILY_TONE_COUNT = 10;

export function familyColorIndex(family) {
  const key = String(family ?? "");
  if (Object.prototype.hasOwnProperty.call(FAMILY_COLOR_ANCHORS, key)) return FAMILY_COLOR_ANCHORS[key];
  // FNV-1a 的简化版：只求稳定、分布均匀，不需要密码学强度
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % FAMILY_TONE_COUNT;
}

/**
 * 给「一张图里的若干渠道」分配色档：**图内唯一性优先**。
 *
 * 规则：
 *   1. 按传入顺序（= 渠道在这张图里的首次出现顺序）逐个别分配；
 *   2. 起点是 `familyColorIndex(family)`；
 *   3. 该档已被这张图里更早的渠道占用 → 顺延到下一个未占用档位（环形）；
 *   4. 因此**无撞车时**同一个渠道在任何图、任何区间都是同一个颜色
 *      （起点链上它总是第一个到）。
 *
 * 一张图超过 10 个渠道时必然复用（鸽笼原理，10 档色板）。线上实测一栏最多
 * 6 个渠道，所以实际不会耗到复用；这条注释是为了别把「图内唯一」当成
 * 无条件的承诺。
 *
 * @param {string[]} families 渠道 id（含重复也行，重复只占一次位）
 * @returns {Map<string, number>} family → 色档（0..9）
 */
export function allocateFamilyTones(families) {
  const used = new Set();
  const out = new Map();
  for (const family of families || []) {
    const key = String(family ?? "");
    if (out.has(key)) continue;
    const start = familyColorIndex(key);
    let tone = start;
    for (let step = 0; step < FAMILY_TONE_COUNT; step += 1) {
      tone = (start + step) % FAMILY_TONE_COUNT;
      if (!used.has(tone)) break;
    }
    used.add(tone);
    out.set(key, tone);
  }
  return out;
}

/**
 * 取某个额度项的展示口径，返回 { remaining, total, pct, tone }。
 * 数字与百分比同源（都由 total/used 算出），不会再出现「数字说剩很多、条却见底」。
 */
export function creditBar(name, quota) {
  const total = Number(quota?.total) || 0;
  if (total <= 0) return "";
  const used = Math.min(Math.max(0, Number(quota?.used) || 0), total);
  const remaining = Math.max(0, total - used);
  // 条长 = 剩余比例：进度条越短越危险，与主数字「剩余积分」方向一致。
  const pct = percent(remaining, total);
  const tone = pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
  const expiry = quota?.resetAt ? new Date(quota.resetAt) : null;
  const expiryText = expiry && !Number.isNaN(expiry.getTime())
    ? `到期 ${expiry.getFullYear()}-${String(expiry.getMonth() + 1).padStart(2, "0")}-${String(expiry.getDate()).padStart(2, "0")} ${String(expiry.getHours()).padStart(2, "0")}:${String(expiry.getMinutes()).padStart(2, "0")}:${String(expiry.getSeconds()).padStart(2, "0")}`
    : "";
  // 百分比轴（上游只给比例，total 恒 100）：右侧只说「剩余 N%」，
  // 不把 100 当成 100 积分展示（此前 kimiwork 窗口会把 0% 已用显示成「剩余 0」）。
  const formatNumber = quota?.unit === "词元" ? fmtToken : fmtCredit;
  const unit = quota?.unit ? ` ${quota.unit}` : "";
  const right = quota?.percent
    ? (quota?.used == null ? "占比未知" : `剩余 ${pct.toFixed(0)}%`)
    : `剩余 ${esc(formatNumber(remaining))} / 共 ${esc(formatNumber(total))}${esc(unit)}`;
  const note = quota?.note ? ` <span class="muted" style="font-size:10.5px">${esc(quota.note)}</span>` : "";
  // 纯余额行（balance 标注、used 恒 0）：没有分母可算，不画满格进度条。
  // 画了就是「永远 100%」——那正是用户看到的问题。
  const balanceOnly = quota?.balance != null && !quota?.percent && !Number(quota?.used);
  const unknownPercent = quota?.percent && quota?.used == null;
  const track = balanceOnly || unknownPercent
    ? ""
    : `<div class="usage-track"><div class="usage-fill ${tone}" style="width:${pct.toFixed(1)}%"></div></div>`;
  const rightText = balanceOnly
    ? `余额 ${esc(formatNumber(remaining))}${esc(unit)}`
    : right;
  const usedPct = total > 0 ? Math.max(0, Math.min(100, (used / total) * 100)) : 0;
  const decoratedRight = quota?.displayText ? esc(quota.displayText) : (quota?.showUsedPercent ? `${rightText} · 已用 ${usedPct.toFixed(0)}%` : rightText);
  const lifetime = quota?.lifetime ? ` <span class="muted" style="font-size:10.5px">${esc(quota.lifetime)}</span>` : "";
  // ★ 2026-11-17：主口径标记。窗口型渠道有 2+ 条额度行（5 小时窗口 / 周窗口），
  //   主数字只取其中一个；不标出来的话用户会问「为什么大数字和这两条哪条都对不上」。
  const primaryTag = quota?.isPrimary ? ' <span class="tag tag-primary" title="主数字取此窗口">主口径</span>' : "";
  const grantRows = (Array.isArray(quota?.grants) ? quota.grants : [])
    .filter((grant) => grant?.expireAt && !Number.isNaN(new Date(grant.expireAt).getTime()))
    .sort((a, b) => new Date(a.expireAt) - new Date(b.expireAt))
    .map((grant) => {
      const expiry = new Date(grant.expireAt);
      const expiryText = `${expiry.getFullYear()}-${String(expiry.getMonth() + 1).padStart(2, "0")}-${String(expiry.getDate()).padStart(2, "0")} ${String(expiry.getHours()).padStart(2, "0")}:${String(expiry.getMinutes()).padStart(2, "0")}:${String(expiry.getSeconds()).padStart(2, "0")}`;
      const granted = grant.grantAt && !Number.isNaN(new Date(grant.grantAt).getTime())
        ? `发放 ${new Date(grant.grantAt).getFullYear()}-${String(new Date(grant.grantAt).getMonth() + 1).padStart(2, "0")}-${String(new Date(grant.grantAt).getDate()).padStart(2, "0")} · `
        : "";
      return `<div class="muted" style="font-size:10.5px">${esc(grant.eventName || "积分包")} +${esc(fmtCredit(Number(grant.points) || 0))} · ${granted}到期 ${esc(expiryText)}</div>`;
    }).join("");
  return `<div class="usage-wrap">
    <div class="usage-top">
      <span>${esc(name)}${lifetime}${primaryTag}${expiryText ? ` <span class="muted" style="font-size:10.5px">${esc(expiryText)}</span>` : ""}${note}</span>
      <span>${decoratedRight}</span>
    </div>
    ${track}
    ${grantRows}
  </div>`;
}

/**
 * 账号卡主行：剩余积分（大数字）+ 占比 + 进度条 + 已用。
 * 无总额度（例如只报了一个剩余值的渠道）时退化成单行数字，不画空条。
 * percentMode（上游只给比例的渠道）：主数字是「剩余百分比」。
 * dailyQuota（每日配额渠道，如 Loomy 每天 5000）：主数字是「今天还剩多少」。
 */
export function creditHeadline(summary) {
  const remaining = Number(summary?.remaining) || 0;
  const total = Number(summary?.total) || 0;
  const unit = summary?.unit ? ` ${summary.unit}` : "";

  // ── 每日配额渠道：分母固定是每日发放量，进度条表达「今天用了多少」 ──
  if (summary?.dailyQuota) {
    const quota = Number(summary.dailyQuota.quota) || 0;
    const used = Math.max(0, quota - Math.min(remaining, quota));
    const pct = percent(Math.min(remaining, quota), quota);
    const tone = pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
    return `<div class="credit-head">
      <span class="credit-main">${esc(fmtCredit(remaining))}</span>
      <span class="credit-unit">/ ${esc(fmtCredit(quota))} 今日剩余</span>
      <span class="credit-pct ${tone}">${pct.toFixed(0)}%</span>
    </div>
    <div class="usage-track"><div class="usage-fill ${tone}" style="width:${pct.toFixed(1)}%"></div></div>
    <div class="credit-foot">今日已用 ${esc(fmtCredit(used))} · 每日 ${esc(fmtCredit(quota))}（次日 0 点刷新）</div>`;
  }

  if (summary?.percentMode) {
    const pct = Math.max(0, Math.min(100, remaining));
    const tone = pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
    // ★ 2026-11-17：百分比渠道也要说清楚「这是哪个窗口的主口径」。
    //   原来只写「剩余额度」，而 Ollama/OpenDesign/KimiCode 都是双窗口
    //   （5 小时 + 周），用户无法判断这个数字对应哪一段时间。
    //   后端现在把主口径定为周窗口（见 quota-service.pickPrimaryWindow），
    //   这里把窗口名标出来，窗口明细由下面的 quotaBars 列出。
    const windowName = summary?.primaryWindow || summary?.primaryName || "";
    const unitText = windowName ? `${esc(windowName)}剩余` : "剩余额度";
    const others = Array.isArray(summary?.windows) ? summary.windows.filter((w) => w && w.name !== windowName) : [];
    const othersText = others.length
      ? ` · ${others.map((w) => {
          const t = Number(w.total) || 100;
          const u = Math.min(Math.max(0, Number(w.used) || 0), t);
          return `${esc(w.name)} ${Math.round(((t - u) / t) * 100)}%`;
        }).join(" · ")}`
      : "";
    return `<div class="credit-head">
      <span class="credit-main">${pct.toFixed(0)}%</span>
      <span class="credit-unit">${unitText}</span>
    </div>
    <div class="usage-track"><div class="usage-fill ${tone}" style="width:${pct.toFixed(1)}%"></div></div>
    <div class="credit-foot">已用 ${(100 - pct).toFixed(0)}%（上游只提供比例，无绝对积分数）${othersText}</div>`;
  }
  // 只有余额、没有真分母：**不画进度条**。
  // 旧实现拿余额当分母，于是 used 恒 0 → 进度条永远满格（用户反馈
  // 「进度条好像永远都是百分百」）。这里退化成分行数字，把「没有分母」如实表现出来。
  const fmtVal = summary?.unit === "词元" ? fmtToken : fmtCredit;
  if (!summary?.hasTotal || total <= 0 || summary?.balanceOnly || summary?.hasTrueTotal === false) {
    return `<div class="credit-head">
      <span class="credit-main">${esc(fmtVal(remaining))}</span>
      <span class="credit-unit">${summary?.unit ? `剩余额度${esc(unit)}` : "剩余积分"}</span>
    </div>
    <div class="credit-foot muted">上游只返回当前余额，没有总额度，无法计算占比</div>`;
  }
  const used = Math.min(Math.max(0, Number(summary.used) || 0), total);
  const pct = percent(remaining, total);
  const tone = pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
  return `<div class="credit-head">
    <span class="credit-main">${esc(fmtVal(remaining))}</span>
    <span class="credit-unit">/ ${esc(fmtVal(total))} ${summary?.unit ? `剩余额度${esc(unit)}` : "剩余积分"}</span>
    <span class="credit-pct ${tone}">${pct.toFixed(0)}%</span>
  </div>
  <div class="usage-track"><div class="usage-fill ${tone}" style="width:${pct.toFixed(1)}%"></div></div>
  <div class="credit-foot">已用 ${esc(fmtVal(used))}${esc(unit)}</div>`;
}

export function museWebCreditBlock(summary) {
  const detail = summary?.museweb || {};
  const extra = detail.extraTokens || {};
  const usedPercent = Number(extra.usedPercent);
  const extraRow = extra.displayText
    ? {
        ...extra,
        used: Number.isFinite(usedPercent) ? usedPercent : 0,
        total: 100,
        remaining: Number.isFinite(usedPercent) ? 100 - usedPercent : 100,
        percent: true,
      }
    : {
        ...extra,
        total: Number(extra.displayValue ?? extra.total) || 0,
        remaining: Number(extra.displayValue ?? extra.remaining) || 0,
        used: Number.isFinite(usedPercent)
          ? (Number(extra.displayValue ?? extra.total) || 0) * usedPercent / 100
          : extra.used,
        showUsedPercent: true,
      };
  return `<div class="credit-block museweb-credit">
    ${creditBar("免费版 · 每周限额", detail.weekly || {})}
    ${creditBar("永久额度", extraRow)}
  </div>`;
}

/**
 * 账号额度总口径（**唯一实现**，账号页与额度页共用）。
 *
 * ── 为什么必须只有一个实现
 *   这里曾经是两份：额度页用本函数，账号页自己遍历 `quotas` 逐行求和。
 *   两套算法对同一份数据必然得出不同结论，实测：
 *     · CodeBuddy（53~77 个 Bonus Pack，多数已用满）→ 账号页 66% / 额度页 0%
 *     · Trae（主包用满、另一包还剩 200）           → 账号页 84% / 额度页 100%
 *     · 只报余额的渠道（CatPaw/AutoClaw/Accio）     → 账号页 0%  / 额度页 100%
 *   口径只能有一个出处，页面不许再自己推导。
 *
 * ── 数据来源
 *   优先后端归一后的 `creditSummary`（quota-service.summarizeQuota，
 *   所有渠道同一算法：批次型全加、窗口型取最紧、余额型不算比例）；
 *   老数据没有该字段时才本地兜底。
 *
 * @returns {{remaining:number, total:number, used:number, hasTotal:boolean,
 *            hasTrueTotal:boolean, percentMode:boolean, remainPct:number|null,
 *            dailyQuota?:object, displayKind?:string}}
 */
export function creditTotals(item) {
  if (item?.creditSummary) return item.creditSummary;
  const totalPoints = item?.quotas?.["Total Points"];
  const total = Number(totalPoints?.total) || 0;
  if (total > 0) {
    const used = Math.min(Math.max(0, Number(totalPoints?.used) || 0), total);
    const remaining = Math.max(0, total - used);
    return {
      remaining, total, used,
      hasTotal: true,
      hasTrueTotal: true,
      percentMode: false,
      remainPct: total > 0 ? (remaining / total) * 100 : null,
    };
  }
  // 兜底路径同样要标 hasTrueTotal:false —— 没有真分母，不能画比例条
  return {
    remaining: Number(item?.credits) || 0,
    total: 0,
    used: 0,
    hasTotal: false,
    hasTrueTotal: false,
    percentMode: false,
    remainPct: null,
  };
}

/**
 * 剩余百分比（0~100），无分母时 null。
 *
 * 与额度页同向、同源：进度条长度 = 剩余比例，越短越危险。
 * museweb 是双轴（每周比例 + 永久词元），没有单一比例，返回 null 由调用方另作展示。
 */
export function quotaRemainPercent(item) {
  if (!item || item.error) return null;
  const t = creditTotals(item);
  if (t.displayKind === "museweb") return null;
  // 混装账号（百分比窗口行 + 数值余额行，如 MiniMax 有套餐 / KimiCode 加油包）：
  // 后端 hasTrueTotal=false（余额行没有真分母），但 remainPct 来自窗口行，是真实比例。
  // 只要存在 percent:true 的行就放行，避免账号页把这类号误报成「仅返回余额」。
  // 纯余额渠道（MiniMax 无套餐 / CatPaw 等）没有 percent 行，行为不变。
  const hasPercentRow = Object.values(item.quotas || {}).some((q) => q?.percent === true);
  if (t.hasTrueTotal === false && !t.percentMode && !t.dailyQuota && !hasPercentRow) return null;
  // remainPct 缺失（null/undefined）要如实返回 null；Number(null) === 0，
  // 不拦住就会把「没有比例」误报成 0%（历史缺陷，进度条恒为 0）。
  // ★ 只在**没有真分母**的通道生效（余额型：比例本来就无从谈起）。
  //   有真分母的渠道（codebuddy / trae / zcode / qoder / codearts / ollama /
  //   opendesign / doubao / dumate / amazonquick / xiaohuanxiong / commandcode /
  //   officeace …）remainPct=null 的语义是「真分母为 0、额度已用尽」（total=0），
  //   HEAD 行为是 Number(null)===0 → 0% + 空进度条；这里若一并拦住，
  //   额度用尽的账号会从「0%」退化成「仅返回余额」，属于行为回归。
  if (t.hasTrueTotal === false && t.remainPct == null) return null;
  const pct = Number(t.remainPct);
  if (!Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

/**
 * 该账号的配额进度条是不是**窗口口径**（而不是积分/余额口径）。
 *
 * 混装账号（百分比窗口行 + 数值余额行，如 MiniMax 有套餐 / KimiCode 加油包）：
 * 后端 creditSummary 按余额语义汇总（hasTrueTotal=false），但 remaining/总量
 * 是窗口的百分比轴。账号页画的进度条说到底是窗口剩余比例，title 必须如实
 * 说明「这是窗口」——否则和额度页主数字（积分余额）并列时会被误读成同一口径。
 *
 * 判据与 quotaRemainPercent 放行混装账号的条件完全同源：
 *   hasTrueTotal === false（没有真分母）且存在 percent:true 的窗口行。
 * 纯余额渠道（MiniMax 无套餐 / CatPaw）→ false；真分母渠道（CodeBuddy 等）→ false。
 */
export function quotaPercentIsWindowBasis(item) {
  if (!item || item.error) return false;
  const t = creditTotals(item);
  if (t.hasTrueTotal !== false) return false;
  return Object.values(item.quotas || {}).some((q) => q?.percent === true);
}

/** 窗口名归一（前端侧的等价物，与后端 canonicalWindowLabel 同规则）。 */
function canonicalWindow(name) {
  const key = String(name || "").trim();
  if (/^session$/i.test(key) || /^5\s*小时窗口$/.test(key)) return "5 小时窗口";
  if (/^weekly$/i.test(key) || /^周限额$|^周窗口$|^7\s*天窗口$/.test(key)) return "周窗口";
  if (/^monthly$/i.test(key) || /^月限额$|^月窗口$/.test(key)) return "月窗口";
  return key;
}

/**
 * 一个账号的**额度行**（归一后），供进度条文法渲染。
 *
 * ★ 2026-11-26（UI-1）：从 quotaBars 里抽出来的纯函数 —— 额度页的新账号卡
 *   需要「一行一个窗口，标签左 / 数值右 / 条在下」，而 quotaBars 输出的是
 *   旧的多行 HTML。如果账号卡自己再遍历一次 `item.quotas`，就会出现
 *   「同一份窗口数据两套过滤/排序规则」——那正是本仓反复踩过的坑。
 *   所以归一（过滤聚合行 / 归一名 / 主口径优先 / 窗口永不隐藏）只在这里做一次。
 *
 * @returns {Array<{name, displayName, q, resetAt, expired, rank, lifetime, isPrimary}>}
 */
export function quotaRows(item) {
  const now = Date.now();
  const primaryCanonical = canonicalWindow(item?.creditSummary?.primaryWindow || "");
  return Object.entries(item?.quotas || {})
    .filter(([name, q]) => name !== "Total Points" && name !== "累计消耗" && q && (Number(q.total) > 0 || q.balance != null || q.percent))
    .map(([name, q]) => {
      const raw = q.resetAt;
      const numeric = Number(raw);
      const parsed = Number.isFinite(numeric) ? numeric : Date.parse(raw);
      const resetAt = parsed > 0 && parsed < 100_000_000_000 ? parsed * 1000 : parsed || 0;
      const expired = resetAt > 0 && resetAt <= now;
      const rank = resetAt > now ? 0 : resetAt > 0 && expired ? 3 : 1;
      let lifetime = "永久";
      // 窗口类的后缀统一走中文（原来 weekly → 「每周」、周限额 → 「每周」但
      // 中文「周限额」渠道名本身又出现在标签里，读起来是「周限额 每周」重复）
      if (resetAt) lifetime = "限时";
      else if (/每日|今日|daily/i.test(name)) lifetime = "每日";
      else if (/每周|周限额|周窗口|weekly/i.test(name)) lifetime = "每周";
      else if (/每月|每月限额|月窗口|月限额|monthly/i.test(name)) lifetime = "每月";
      // 展示名统一（原来的「周限额」在页面上显示成「周窗口」，与其它渠道一致）
      const displayName = canonicalWindow(name);
      return {
        name,
        displayName,
        q,
        resetAt,
        expired,
        rank,
        lifetime,
        isPrimary: Boolean(primaryCanonical) && displayName === primaryCanonical,
      };
    })
    .filter(({ q, resetAt, isPrimary, displayName }) => {
      // ★ 2026-11-18：**时间窗口类额度一律显示，不做「剩余为 0 就隐藏」过滤**。
      //
      //   ── 为什么必须改（用户报「5 小时限额后进度条消失」）
      //   这条 filter 原意是「用完的额度批次不必占版面」（CodeBuddy 有几十个
      //   Bonus Pack，用尽的确实该收起来）。但把它套在**窗口**上就是错的：
      //   窗口到期会自动刷新，剩 0% 恰恰是用户最需要看到的状态
      //   （「现在为什么调不通 → 看一眼就知道 5 小时窗口烧完了，X 点恢复」）。
      //
      //   实测：OpenDesign 周窗口用尽时，卡片上只剩「周窗口 0%」一条，
      //   5 小时窗口那行（明明还剩 100%）被自己的 remaining>0 条件判掉 ——
      //   因为它的 used=0/total=100 算出 remaining=100 仍大于 0，却因为
      //   isPrimary 判定失败而走进这条 filter 的分支…… 真实原因是窗口名
      //   归一后 `5 小时窗口` 与 primaryWindow `周窗口` 不等，于是它按普通行
      //   参与过滤，而 Ollama 侧同类行剩 0% 就被删了 → 两个渠道长得不一样。
      //   结论：窗口型行（带 resetAt 且是时间窗口名）永不隐藏。
      if (isPrimary) return true;
      if (/窗口|周限额|周窗口|月限额|滚动/.test(String(displayName || ""))) return true;
      if (!resetAt) return true;
      const used = Math.max(0, Number(q.used) || 0);
      const remaining = q.percent
        ? 100 - used
        : Number.isFinite(Number(q.remaining)) ? Number(q.remaining) : (Number(q.total) || 0) - used;
      return remaining > 0;
    })
    // 主口径优先，其次按到期时间
    .sort((a, b) => (Number(b.isPrimary) - Number(a.isPrimary)) || a.rank - b.rank || a.resetAt - b.resetAt || a.name.localeCompare(b.name));
}

/**
 * 一行额度 → 「标签 / 数值 / 条」三件套的数据（不生成 HTML）。
 *
 * 额度页账号卡用这个再包自己的 DOM 结构；quotaBars 用 creditBar 渲染旧样式。
 * 口径（条长 = 剩余比例、threshold 10/30、纯余额不画条）两处必须同源。
 */
export function quotaRowView(row) {
  const q = row?.q || {};
  const total = Number(q.total) || 0;
  const used = Math.min(Math.max(0, Number(q.used) || 0), total > 0 ? total : Number.MAX_SAFE_INTEGER);
  const balanceOnly = q.balance != null && !q.percent && !Number(q.used);
  const unknownPercent = Boolean(q.percent) && q.used == null;
  const pct = total > 0 ? percent(Math.max(0, total - used), total) : 0;
  const pctRounded = Math.max(0, Math.min(100, Math.round(pct)));
  const tone = pctRounded <= 10 ? "danger" : pctRounded <= 30 ? "warn" : "";
  const isToken = q.unit === "词元";
  const fmt = isToken ? fmtToken : fmtCredit;
  let value;
  if (balanceOnly) {
    value = `余额 ${fmt(q.balance ?? total)}${q.unit ? ` ${q.unit}` : ""}`;
  } else if (unknownPercent) {
    value = "占比未知";
  } else if (q.percent) {
    value = `${pctRounded}%`;
  } else {
    value = `剩余 ${fmt(Math.max(0, total - used))} / ${fmt(total)}${q.unit ? ` ${q.unit}` : ""}`;
  }
  return {
    label: row?.displayName || row?.name || "",
    value,
    // ★ 返工 P1-1：余额型 / 占比未知的行**没有比例可算**，返回 null 而不是 0。
    //   返回 0 会让调用方把它当成「剩余 0%」→ 判 danger → 画一条红色细条。
    pct: balanceOnly || unknownPercent ? null : pctRounded,
    tone: balanceOnly || unknownPercent ? "" : tone,
    bar: !(balanceOnly || unknownPercent),
    note: q.note || "",
    isPrimary: Boolean(row?.isPrimary),
    lifetime: row?.lifetime || "",
  };
}

export function quotaBars(item, { maxVisible = 6, groupBatches = false } = {}) {
  const rows = quotaRows(item);
  const render = ({ name, displayName, q, resetAt, lifetime, isPrimary }) => creditBar(displayName || name, {
    ...q,
    resetAt: resetAt || q.resetAt,
    lifetime,
    isPrimary,
    showUsedPercent: q.unit === "词元",
  });
  if (rows.length === 0) return "";
  // ── groupBatches: true → 先把「批量同类维度」合并，再渲染
  // 默认 false 走下面原逻辑，旧 13 页行为 100% 不变（一行都没改）。
  // 背景：生产实测 codebuddy-cn 一个账号返回 45-71 个配额维度（Bonus Pack 1..65），
  // 逐条显示时用户读不到「总共还能用多少」。
  if (groupBatches) {
    return renderGroupedQuotaBars(rows, render, maxVisible);
  }
  const visible = rows.slice(0, Math.max(1, maxVisible));
  const hidden = rows.slice(visible.length);
  return `<div class="credit-block quota-bars">
    ${visible.map(render).join("")}
    ${hidden.length ? `<details class="quota-more"><summary>另有 ${hidden.length} 项额度</summary>${hidden.map(render).join("")}</details>` : ""}
  </div>`;
}

/**
 * groupBatches 模式的渲染：合并条在前，单条在后，超出部分进 <details> 折叠。
 *
 * @param {Array} rows        原始配额行 [{name, q, resetAt, lifetime}]
 * @param {Function} render   单行渲染（creditBar）
 * @param {number} maxVisible 单条最多显示几条
 */
function renderGroupedQuotaBars(rows, render, maxVisible) {
  const { singles, batches } = groupQuotaRows(rows);
  const merged = batches.map((b) => renderBatch(b));
  const visibleSingles = singles.slice(0, Math.max(1, maxVisible));
  const hiddenSingles = singles.slice(visibleSingles.length);
  return `<div class="credit-block quota-bars">
    ${merged.join("")}
    ${visibleSingles.map(render).join("")}
    ${hiddenSingles.length ? `<details class="quota-more"><summary>另有 ${hiddenSingles.length} 项额度</summary>${hiddenSingles.map(render).join("")}</details>` : ""}
  </div>`;
}

/**
 * 合并条：「Bonus Pack ×65 · 合计 6500 · 已用 320 · 剩余 6180 · 最近到期 11-12」
 *
 * percentMode 时 used 为 null（百分比不可求和），改报「N 项 · 已用满 M 项」。
 */
function renderBatch(b) {
  const count = b.count;
  const label = esc(String(b.label || "批量额度"));
  let right;
  if (b.used === null) {
    right = `${count} 项 · 已用满 ${b.fullCount} 项`;
  } else {
    const totalAll = b.total * count;
    right = `合计 ${fmtCredit(totalAll)} · 已用 ${fmtCredit(b.used)} · 剩余 ${fmtCredit(Math.max(0, totalAll - b.used))}`;
  }
  const expiry = b.nextExpire ? new Date(b.nextExpire) : null;
  const expiryText = expiry && !Number.isNaN(expiry.getTime())
    ? `最近到期 ${expiry.getFullYear()}-${String(expiry.getMonth() + 1).padStart(2, "0")}-${String(expiry.getDate()).padStart(2, "0")}`
    : "";
  return `<div class="credit-bar credit-bar--batch">
    <div class="credit-bar-head"><span class="credit-name">${label} ×${count}</span><span class="credit-value num">${esc(right)}</span></div>
    ${expiryText ? `<div class="credit-note muted">${esc(expiryText)}</div>` : ""}
  </div>`;
}

export function sectionHead(title, desc, actions = "") {
  return `<div class="section-head"><div><h2>${esc(title)}</h2>${desc ? `<p>${esc(desc)}</p>` : ""}</div>${actions ? `<div class="panel-actions">${actions}</div>` : ""}</div>`;
}

export function statCard({ iconName = "activity", tone = "", value = "—", label = "", sub = "" }) {
  return `<div class="stat-card">
    <div class="stat-icon ${tone}">${icon(iconName, 19)}</div>
    <div class="stat-value">${esc(value)}</div>
    <div class="stat-label">${esc(label)}</div>
    ${sub ? `<div class="stat-sub">${esc(sub)}</div>` : ""}
  </div>`;
}

export function emptyState({ iconName = "info", title = "暂无数据", text = "", action = "" }) {
  return `<div class="empty">
    <div class="empty-icon">${icon(iconName, 21)}</div>
    <div class="empty-title">${esc(title)}</div>
    ${text ? `<div class="empty-text">${esc(text)}</div>` : ""}
    ${action || ""}
  </div>`;
}

export function loadingBlock(rows = 3) {
  return `<div class="loading-block">${Array.from({ length: rows }, (_, i) => `<div class="skeleton ${i === 0 ? "w80" : i === 1 ? "w60" : "w40"}"></div>`).join("")}</div>`;
}

/**
 * 渠道标签。
 *
 * `label` 可选：自定义渠道的 provider 是内部 id（`ch-…`），PROVIDER_META 认不出，
 * 不传 label 会显示成一串 hex。调用方若有渠道名就传进来。
 *
 * ★ UI-3b G2：新增可选的 `opts.full` —— 显示渠道**显示名**（`meta.label`）而不是
 *   内部缩写（`meta.short`，如 `AC-CN`）。默认 `false`，所有既有调用点行为不变
 *   （日志等紧凑页面仍用缩写）；任务计划页有空间，传 `{ full: true }`。
 *   `title` 永远带缩写 / label 的对照，鼠标悬停能认出是哪个渠道。
 *   显式传 `label` 时仍以 `label` 为准（自定义渠道名优先于元数据）。
 */
export function providerTag(provider, label = "", opts = {}) {
  const meta = providerMeta(provider);
  const text = label || (opts && opts.full ? meta.label : meta.short);
  const title = `${meta.label}${meta.short && meta.short !== meta.label ? `（${meta.short}）` : ""}`;
  return `<span class="tag tag-${esc(meta.tone)}" title="${esc(title)}">${esc(text)}</span>`;
}

export function familyTag(family) {
  const meta = familyMeta(family);
  return `<span class="tag tag-${esc(meta.tone)}">${esc(meta.short)}</span>`;
}

export function platformTag(platform) {
  const meta = platformMeta(platform);
  return `<span class="tag tag-${esc(meta.tone)}">${esc(meta.short)}</span>`;
}

export function platformLogo(platform, size = 20) {
  const meta = platformMeta(platform);
  return `<span class="platform-logo ${esc(meta.tone)}">${platformIcon(platform, size)}</span>`;
}

export function rateBadge(model) {
  if (model.rateMultiplier === undefined || model.rateMultiplier === null) {
    return `<span class="pill pill-unknown">倍率未公布</span>`;
  }
  if (model.rateMultiplier === 0) {
    return `<span class="pill pill-healthy">免费</span>`;
  }
  const details = [];
  if (model.valueMultiple != null) details.push(`每 $1 换回 $${model.valueMultiple} 官方额度`);
  if (model.planCostRatio != null) details.push(`套餐单价倍率 ${model.planCostRatio}x（支付价 / 额度，越小越划算）`);
  if (model.monthlyLimitUsd != null) details.push(`Monthly limit $${model.monthlyLimitUsd}`);
  if (model.costMultiplier != null) details.push(`模型单价倍率 ${model.costMultiplier}x`);
  if (model.tokenPrices) {
    const prices = model.tokenPrices;
    details.push(`Input $${prices.input ?? "-"} / Output $${prices.output ?? "-"} / Cached Read $${prices.cachedRead ?? "-"} / Cached Write $${prices.cachedWrite ?? "-"}`);
  }
  return `<span class="pill pill-rate" title="${esc(details.join("；"))}">${esc(model.rateMultiplier)}x</span>`;
}

export function copyIconButton(text, label = "复制") {
  return `<button type="button" class="btn btn-sm btn-ghost" data-copy-text="${esc(text)}" title="${esc(label)}">${icon("copy", 14)}<span>${esc(label)}</span></button>`;
}

export function errorMessage(err) {
  if (!err) return "未知错误";
  if (err.status === 401) return "需要网关 API Key";
  return err.message || String(err);
}
