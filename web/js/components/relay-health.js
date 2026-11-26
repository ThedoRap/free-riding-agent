/**
 * 中继健康结果的「新鲜度」判定与展示文案（登录修复批 L3）。
 *
 * ── 为什么要有这个模块
 *   中继页此前只显示三态胶囊（健康 / 配置异常 / 不可达），不显示检测时间。
 *   线上实测：显示「健康」的 6 条里有 5 条当时完全不通，显示「不可达」的
 *   2 条反而全通 —— 用户没有任何线索判断这个结论是几分钟前还是几天前的。
 *   登录卡要「自动选一条能用的中继」，更不能拿一条陈旧结果替用户做主。
 *
 * 阈值与后端 relays/probe-scheduler.js 同值（那里是探测调度与落盘的判据）：
 *   ≤ 15 分钟 = 新鲜（可用于自动选中）
 *   > 30 分钟 = 过期（面板标警告色「结果可能已过期」）
 *   15~30 分钟 = 偏旧（仍显示时间，但不标红）
 *
 * ★ 审查 P2-1：新鲜阈值从 10 分钟提到 15 分钟，并把复检间隔降到 5 分钟。
 *   阈值与间隔相等时，两轮之间只要有一条中继吃满单条超时，偏移漂移就会让
 *   另一条先「不新鲜」再被刷新 —— 那段窗口里打开出海渠道卡会显示误导性的
 *   「没有检测到可用的出网通道」。15 / 5 = 3 倍余量，窗口消失。
 */

const FRESH_MS = 15 * 60_000;
const STALE_MS = 30 * 60_000;

/**
 * lastTest 的年龄与新鲜度。
 *
 * @param {{status?:string, testedAt?:string|null}|null} lastTest
 * @param {number} [now]
 * @returns {{ageMs:number|null, status:string, fresh:boolean, stale:boolean}}
 *   ageMs 不可知时为 null（缺 testedAt / 解析失败 / 时间在未来）。
 */
export function relayFreshness(lastTest, now = Date.now()) {
  const status = String(lastTest?.status || "");
  const at = Date.parse(String(lastTest?.testedAt || ""));
  if (!Number.isFinite(at) || at > now) {
    // 缺时间戳，或时间在未来（时钟漂移）→ 无法判断年龄，一律不新鲜。
    return { ageMs: null, status, fresh: false, stale: true };
  }
  const ageMs = now - at;
  return {
    ageMs,
    status,
    fresh: status === "healthy" && ageMs <= FRESH_MS,
    stale: ageMs > STALE_MS,
  };
}

/** 「刚刚 / 3 分钟前 / 2 小时前 / 4 天前」；不可知时返回 null。 */
export function relayAgeText(ageMs) {
  if (ageMs == null || !Number.isFinite(ageMs)) return null;
  if (ageMs < 60_000) return "刚刚";
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/**
 * 中继页状态胶囊旁的检测时间文案。
 *
 * @returns {{text:string, stale:boolean}|null} 没有检测记录时返回 null（不显示）
 */
export function relayTestAgeLabel(lastTest, now = Date.now()) {
  const { ageMs, stale } = relayFreshness(lastTest, now);
  if (ageMs == null) {
    // 有记录但没时间戳：旧格式，明确说「时间未知」，不能沉默
    return lastTest?.status ? { text: "检测时间未知", stale: true } : null;
  }
  const age = relayAgeText(ageMs);
  return { text: stale ? `${age} · 结果可能已过期` : age, stale };
}

/**
 * 登录卡「登录出网通道」下拉项的后缀标记。
 *
 * 规则（与任务书一致，不删除任何中继，只加可见标记）：
 *   不可达            → 「（不通）」
 *   健康但 > 10 分钟 / 从未检测 → 「（未检测）」
 *   配置异常          → 「（配置异常）」
 *   新鲜健康           → 无后缀
 */
export function relayOptionMark(lastTest, now = Date.now()) {
  const { status, ageMs, fresh } = relayFreshness(lastTest, now);
  if (status === "unreachable") return "（不通）";
  if (status === "misconfigured") return "（配置异常）";
  if (fresh) return "";
  if (status === "healthy") return "（未检测）";
  return "（未检测）";
}

/**
 * 某条中继是否可用于「自动选中」。
 * 只有「启用、非演示、新鲜且 healthy」三件齐。
 */
export function isRelaySelectableNow(relay, now = Date.now()) {
  if (!relay || relay.enabled === false || relay.mock === true) return false;
  return relayFreshness(relay.lastTest, now).fresh;
}

/**
 * 选一条可直接用于登录的中继：按列表顺序取第一条新鲜健康的。
 * @returns {object|null}
 */
export function pickFreshRelay(relays, now = Date.now()) {
  return (Array.isArray(relays) ? relays : []).find((relay) => isRelaySelectableNow(relay, now)) || null;
}

/**
 * 中继页顶部汇总（审查 P2-6）。
 *
 * 只统计**状态明确**的记录：`lastTest` 存在且 `status` 属于已知三态。
 * 旧记录可能没有 status 字段（或写了别的值），把它算进「失败」会让
 * 「连通 N · M 个失败」与实际三态对不上。
 *
 * @param {Array<object>} relays
 * @returns {{total:number, enabled:number, ok:number, bad:number, known:number, tested:boolean}}
 */
export function summarizeRelayHealth(relays) {
  const list = Array.isArray(relays) ? relays : [];
  const KNOWN = new Set(["healthy", "misconfigured", "unreachable"]);
  const known = list.filter((r) => r?.lastTest && KNOWN.has(String(r.lastTest.status || "")));
  return {
    total: list.length,
    enabled: list.filter((r) => r?.enabled !== false).length,
    ok: known.filter((r) => r.lastTest.status === "healthy").length,
    bad: known.filter((r) => r.lastTest.status !== "healthy").length,
    known: known.length,
    tested: known.length > 0,
  };
}

/**
 * 「没有可自动选中的中继」时该怎么说（审查 P2-1）。
 *
 * 三种情况对用户的意义完全不同，不能都说成「没有检测到可用的出网通道」：
 *   ① 有条目、最近一次是 healthy 但结果偏旧 → 只是**还没复检到**，
 *      说「检测结果已过期，正在复检」，别让用户以为通道没了；
 *   ② 有条目、状态明确不可用（unreachable / misconfigured）→ 说「没有可用通道」；
 *   ③ 一条都没有（无中继 / 全部停用 / 全是演示）→ 指向『中继』页去添加。
 *
 * @param {Array<object>} relays
 * @param {number} [now]
 * @returns {{note:string, noteTone:"warn"}}
 */
export function describeNoFreshRelay(relays, now = Date.now()) {
  const usable = (Array.isArray(relays) ? relays : [])
    .filter((r) => r && r.enabled !== false && r.mock !== true);
  if (usable.length === 0) {
    return { note: "没有检测到可用的出网通道，请先到『中继』页添加或测试。", noteTone: "warn" };
  }
  const healthyButOld = usable.filter((r) => String(r.lastTest?.status || "") === "healthy");
  if (healthyButOld.length > 0) {
    // ① 只是结果不够新：正在复检，稍等即可
    const ageText = relayAgeText(relayFreshness(healthyButOld[0].lastTest, now).ageMs) || "刚刚";
    return {
      note: `该渠道需要经中继出海；最近一次检测（${ageText}）结果是健康，正在复检，稍等片刻再打开本卡即可自动选中。`,
      noteTone: "warn",
    };
  }
  // ② 有中继但都不健康
  return { note: "没有检测到可用的出网通道，请先到『中继』页添加或测试。", noteTone: "warn" };
}

/** 是否存在「健康但结果偏旧」的中继（供文案与自动选中协作）。 */
export function hasHealthyButStaleRelay(relays, now = Date.now()) {
  return (Array.isArray(relays) ? relays : []).some((r) => (
    r && r.enabled !== false && r.mock !== true
    && String(r.lastTest?.status || "") === "healthy"
    && !relayFreshness(r.lastTest, now).fresh
  ));
}

/**
 * 登录卡「登录出网通道」下拉的选项 HTML（唯一实现）。
 *
 * 调用方（accounts 页）负责传入中继列表；本模块负责「可选值 + 不可用标记」
 * 的渲染口径，避免页面再写一份（两份必然分叉）。
 * 不可用的中继**不删除** —— 用户可能想手动试一条没探测过的出口。
 *
 * @param {Array<object>} relays
 * @param {string|null} selected 预选中的中继 id
 * @param {number} [now]
 * @returns {string}
 */
export function relayOptionsHtml(relays, selected = null, now = Date.now()) {
  const esc = (value) => String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  const usable = (Array.isArray(relays) ? relays : []).filter((r) => r && r.enabled !== false && r.mock !== true);
  return [
    `<option value="">全局中继 / 直连</option>`,
    ...usable.map((r) => {
      const mark = relayOptionMark(r.lastTest, now);
      return `<option value="${esc(r.id)}"${selected === r.id ? " selected" : ""}>`
        + `${esc(r.name || r.id)}（${esc(r.type || "")}）${esc(mark)}</option>`;
    }),
  ].join("");
}
