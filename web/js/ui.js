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
  return `<span class="field-required" title="必填" aria-hidden="true">*</span>`;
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

/** 数字展示：去掉浮点尾巴，最多两位小数。 */
export function fmtCredit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  const rounded = Math.round(n * 100) / 100;
  return String(rounded);
}

export function fmtToken(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 100_000_000) return `${fmtCredit(n / 100_000_000)}亿`;
  if (abs >= 10_000) return `${fmtCredit(n / 10_000)}万`;
  return fmtCredit(n);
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
  if (!summary?.hasTotal || total <= 0 || summary?.balanceOnly || summary?.hasTrueTotal === false) {
    return `<div class="credit-head">
      <span class="credit-main">${esc(fmtCredit(remaining))}</span>
      <span class="credit-unit">${summary?.unit ? `剩余额度${esc(unit)}` : "剩余积分"}</span>
    </div>
    <div class="credit-foot muted">上游只返回当前余额，没有总额度，无法计算占比</div>`;
  }
  const used = Math.min(Math.max(0, Number(summary.used) || 0), total);
  const pct = percent(remaining, total);
  const tone = pct <= 10 ? "danger" : pct <= 30 ? "warn" : "";
  return `<div class="credit-head">
    <span class="credit-main">${esc(fmtCredit(remaining))}</span>
    <span class="credit-unit">/ ${esc(fmtCredit(total))} ${summary?.unit ? `剩余额度${esc(unit)}` : "剩余积分"}</span>
    <span class="credit-pct ${tone}">${pct.toFixed(0)}%</span>
  </div>
  <div class="usage-track"><div class="usage-fill ${tone}" style="width:${pct.toFixed(1)}%"></div></div>
  <div class="credit-foot">已用 ${esc(fmtCredit(used))}${esc(unit)}</div>`;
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
  // 后端明确判定「没有真分母」（只报余额）：不画比例，如实返回 null。
  if (t.hasTrueTotal === false && !t.percentMode && !t.dailyQuota) return null;
  const pct = Number(t.remainPct);
  if (!Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function quotaBars(item, { maxVisible = 6, groupBatches = false } = {}) {
  const now = Date.now();
  // ★ 2026-11-17：窗口型渠道把「主口径」那一条排到最前并标出来。
  //   后端在 creditSummary 里给了 primaryWindow（周窗口优先）。
  //   原来这里按 resetAt 排序，Ollama 的 5 小时窗口因为先到期排第一，
  //   而主数字其实取的是周窗口 —— 第一条和主数字对不上，读起来像两个口径。
  const primaryWindow = item?.creditSummary?.primaryWindow || "";
  /**
   * 窗口名归一（前端侧的等价物，与后端 canonicalWindowLabel 同规则）。
   *
   * ── 为什么必须归一后再比（2026-11-17 实测踩到）
   *   后端把 creditSummary.windows[].name 归一成「周窗口」，
   *   但 `item.quotas` 的**键仍是原始名**「周限额」（解析器写的字面量）——
   *   直接 `name === primaryWindow` 永远不相等，于是：
   *     · 主口径标记（.tag-primary）不出现；
   *     · 主口径那条还会被「剩余>0」过滤掉（ZCode 周窗口正好在用）。
   *   ZCode 因此只显示了一条 5 小时窗口，用户看到的又是「跟别的渠道不一样」。
   */
  const canonical = (name) => {
    const key = String(name || "").trim();
    if (/^session$/i.test(key) || /^5\s*小时窗口$/.test(key)) return "5 小时窗口";
    if (/^weekly$/i.test(key) || /^周限额$|^周窗口$|^7\s*天窗口$/.test(key)) return "周窗口";
    if (/^monthly$/i.test(key) || /^月限额$|^月窗口$/.test(key)) return "月窗口";
    return key;
  };
  const primaryCanonical = canonical(primaryWindow);
  const rows = Object.entries(item?.quotas || {})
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
      const displayName = canonical(name);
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
 */
export function providerTag(provider, label = "") {
  const meta = providerMeta(provider);
  return `<span class="tag tag-${esc(meta.tone)}">${esc(label || meta.short)}</span>`;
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
