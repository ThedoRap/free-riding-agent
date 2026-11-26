import { loginNeedsOffshore } from "../data/channels.js";
import { pickFreshRelay, relayFreshness, describeNoFreshRelay } from "./relay-health.js";

/**
 * 登录卡「登录出网通道」的自动选中 + 说明行（登录修复批 L1 第 2 条）。
 *
 * ── 为什么要有它
 *   线上实点：grok / muse / antigravity / claude / codex 的登录服务都在墙外，
 *   而所有登录卡的下拉默认是「全局中继 / 直连」——对这五个渠道默认值等于必失败，
 *   用户点完只得到一句 `fetch failed`。正确做法是**在卡片打开时**就替用户选中
 *   一条近期实测可用的中继，并说清为什么。
 *
 * ── 规则（与任务书逐条对应）
 *   ① 渠道需要出海 + 当前是直连 + 存在新鲜（≤10 分钟）且 healthy 的中继
 *      → 自动选排在最前（列表顺序）的那条，并给一行说明；
 *   ② 用户手动改过选择后不再自动改（rememberManualPick）；
 *   ③ 没有任何可用中继 → 不改默认值，说明改成「没有检测到可用的出网通道…」。
 *
 * 纯逻辑：输入（provider / relays / current / manual / now），输出
 * { relayId, note, noteTone, changed }。DOM 操作留在调用方，便于测试。
 */

/** provider → 用户是否手动改过该卡的下拉（跨重渲染保留，关窗时清）。 */
const manualPicks = new Set();

/** 记住「用户主动改过这个渠道的选择」——之后不再自动改。 */
export function rememberManualPick(provider) {
  manualPicks.add(String(provider || ""));
}

/** 清除手动标记（弹层关闭 / 换渠道时调用）。 */
export function forgetManualPick(provider) {
  if (provider) manualPicks.delete(String(provider));
  else manualPicks.clear();
}

/** 用户是否手动改过该卡的选择。 */
export function hasManualPick(provider) {
  return manualPicks.has(String(provider || ""));
}

/**
 * 计算卡片打开时应选哪条中继、以及下拉下方的说明。
 *
 * @param {object} p
 * @param {string} p.provider
 * @param {Array<object>} p.relays   中继列表（含 enabled / mock / lastTest）
 * @param {string} [p.current]       当前下拉值（"" = 直连）
 * @param {boolean} [p.manual]       用户是否手动改过（默认读内部标记）
 * @param {number} [p.now]
 * @returns {{relayId:string, note:string, noteTone:"info"|"warn"|"", changed:boolean}}
 */
export function resolveRelaySelection({ provider, relays = [], current = "", manual, now = Date.now() } = {}) {
  const manualPicked = manual === undefined ? hasManualPick(provider) : Boolean(manual);
  if (!loginNeedsOffshore(provider)) {
    return { relayId: current || "", note: "", noteTone: "", changed: false };
  }
  // ② 用户手动改过 → 尊重用户，一个字符都不改
  if (manualPicked) {
    return { relayId: current || "", note: "", noteTone: "", changed: false };
  }
  // ① 已经有选中继（账号绑定的 / 上一次的）→ 不覆盖，但仍提示新鲜度
  if (current) {
    const relay = relays.find((r) => r.id === current);
    const fresh = relay ? relayFreshness(relay.lastTest, now).fresh : false;
    return {
      relayId: current,
      note: fresh
        ? ""
        : "该渠道的登录服务需要经中继出海；当前选中的中继最近没有通过检测，建议到『中继』页测试或换一条。",
      noteTone: fresh ? "" : "warn",
      changed: false,
    };
  }
  const usable = pickFreshRelay(relays, now);
  // ③ 没有可用中继 → 不改默认值，但要说清是「结果还没复检到」还是「真没有」
  //    （审查 P2-1：阈值与复检间隔相等时，两轮之间会短暂落到这里，
  //     原先一律说「没有检测到可用的出网通道」，在「明明有中继、只是刚过期」时误导）
  if (!usable) {
    const { note, noteTone } = describeNoFreshRelay(relays, now);
    return { relayId: "", note, noteTone, changed: false };
  }
  return {
    relayId: usable.id,
    note: `该渠道的登录服务需要经中继出海，已为你选中「${usable.name || usable.id}」；连不上可换一条。`,
    noteTone: "info",
    changed: true,
  };
}

/**
 * 把解析结果应用到 DOM（选择器 + 说明行）。
 *
 * @param {object} p
 * @param {object} p.dom       DOM 访问层（components/dom-adapter.js 接口）
 * @param {string} p.selectId  选择器 id
 * @param {object} p.resolved  resolveRelaySelection 的返回值
 * @param {string} [p.noteSelector] 说明行选择器（默认 [data-relay-note]）
 * @returns {boolean} 是否真的改了选择器
 */
export function applyRelaySelection({ dom, selectId, resolved, noteSelector = "[data-relay-note]" }) {
  let changed = false;
  if (dom && selectId && resolved) {
    const select = dom.get(`#${selectId}`);
    if (select && resolved.changed && resolved.relayId) {
      dom.setValue(select, resolved.relayId);
      changed = dom.value(select) === resolved.relayId;
    }
    const note = dom.get(noteSelector);
    if (note) {
      dom.setText(note, resolved.note || "");
      dom.show(note, Boolean(resolved.note));
      dom.setClassName(note, `relay-note${resolved.noteTone ? ` is-${resolved.noteTone}` : ""}`);
    }
  }
  return changed;
}
