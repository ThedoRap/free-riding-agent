import { growthRequest, makeAccount } from "./workbuddy-growth.js";

const DEFAULT_WEB_BASE = "https://www.workbuddy.cn";
const WEB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const WRITE_GAP_MS = 1200;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function webBase() {
  return String(process.env.WORKBUDDY_WEB_BASE_URL || "").trim().replace(/\/+$/, "") || DEFAULT_WEB_BASE;
}

function headers(account) {
  return [
    ["Accept", "application/json, text/plain, */*"],
    ["Content-Type", "application/json"],
    ["Origin", DEFAULT_WEB_BASE],
    ["Referer", `${DEFAULT_WEB_BASE}/profile/growth-center`],
    ["x-client-platform", "web"],
    ["User-Agent", WEB_UA],
    ["X-User-Id", account.uid],
    ["X-Domain", DEFAULT_WEB_BASE],
  ];
}

async function buddyCall(account, method, path, body) {
  return growthRequest(account, method, `${webBase()}${path}`, body, headers(account));
}

function failure(call, action) {
  const message = `${action}失败（HTTP ${call.status} code=${call.code ?? "-"} ${call.msg}）`;
  return {
    outcome: "failed",
    message,
    credit: 0,
    energy: 0,
    dailyLimitReached: /今日旅行次数已达上限|旅行次数已达上限|daily[_\s-]*limit/i.test(`${call.msg || ""} ${message}`),
    // 没有已激活的 Buddy 时继续派永远都会 403；交给调度器当天停止，次日再试。
    noActiveBuddy: /no\s+active\s+buddy/i.test(`${call.msg || ""} ${message}`),
  };
}

async function travelConfig(account) {
  const call = await buddyCall(account, "GET", "/activity/growth/buddy/travel/config");
  if (!call.ok) throw new Error(`旅行地点读取失败（HTTP ${call.status} ${call.msg}）`);
  return call.data;
}

async function travelStatus(account) {
  const call = await buddyCall(account, "GET", "/activity/growth/buddy/travel/status");
  if (!call.ok) throw new Error(`旅行状态读取失败（HTTP ${call.status} ${call.msg}）`);
  return call.data;
}

function bestLocation(config, explicitId) {
  const locations = Array.isArray(config?.locations) ? config.locations : [];
  if (explicitId != null) {
    const selected = locations.find((item) => Number(item.id) === Number(explicitId));
    if (selected) return selected;
  }
  return [...locations].sort((a, b) => Number(b.reward_credit_max || 0) - Number(a.reward_credit_max || 0))[0] || null;
}

async function depart(account, location) {
  if (!location) return { outcome: "skipped", message: "没有可派出的旅行地点", credit: 0, energy: 0 };
  const call = await buddyCall(account, "POST", "/activity/growth/buddy/travel/depart", { location_id: location.id });
  if (!call.ok) return failure(call, "派出");
  const status = call.data || {};
  return {
    outcome: "done",
    message: `已派出前往${location.name}，预计 ${status.arrive_at ? new Date(Number(status.arrive_at) * 1000).toISOString() : "待返回"} 回家`,
    credit: 0,
    energy: 0,
    arriveAt: status.arrive_at || null,
  };
}

/** 每日定时：已到家先领取，随后立即再派出；旅行中只显示预计回家时间。 */
export async function runWorkbuddyTravel(token, uid, { nick = "", domain = "copilot.tencent.com", locationId = null } = {}) {
  const account = makeAccount({ uid, token, nick, domain });
  try {
    const status = await travelStatus(account);
    const state = String(status.state || "idle");
    // 已到家奖励与「还能不能再派一次」是两个独立判据：达到日上限也必须先领取，
    // 否则会出现界面仍显示「领取 N 积分」，调度器却以为今天已完成的假成功。
    if (state === "arrived") {
      const claimed = await buddyCall(account, "POST", "/activity/growth/buddy/travel/claim", {});
      if (!claimed.ok) return failure(claimed, "旅行领取");
      const credit = Number(claimed.data?.reward_credit ?? status.reward_credit) || 0;
      if (status.daily_limit_reached === true) {
        return {
          outcome: "done",
          message: `旅行回家 +${credit} credit；今日旅行次数已达上限，不再派出`,
          credit,
          energy: 0,
          dailyLimitReached: true,
          claimed: true,
        };
      }
      await sleep(WRITE_GAP_MS);
      const config = await travelConfig(account);
      const next = await depart(account, bestLocation(config, locationId));
      return { ...next, credit, message: `旅行回家 +${credit} credit；${next.message}` };
    }
    if (state === "traveling") {
      return {
        outcome: "skipped",
        message: `旅行中，预计 ${status.arrive_at ? new Date(Number(status.arrive_at) * 1000).toISOString() : "待返回"} 回家${status.daily_limit_reached === true ? "；到家后领取，今日不再派出" : ""}`,
        credit: 0,
        energy: 0,
        arriveAt: status.arrive_at || null,
        // 即使这是今日最后一次旅行，也必须排到到家时间领取，不能提前停掉。
        dailyLimitReached: false,
      };
    }
    if (status.daily_limit_reached === true) {
      return { outcome: "skipped", message: "今日旅行次数已达上限", credit: 0, energy: 0, dailyLimitReached: true };
    }
    const config = await travelConfig(account);
    const next = await depart(account, bestLocation(config, locationId));
    return { ...next, credit: 0, message: next.message };
  } catch (err) {
    return { outcome: "failed", message: String(err?.message || err), credit: 0, energy: 0 };
  }
}

/** 开盒：按首次余额与次数在本地递减，避免上游额度刷新延迟造成重复开盒。 */
export async function runWorkbuddyGacha(token, uid, { nick = "", domain = "copilot.tencent.com" } = {}) {
  const account = makeAccount({ uid, token, nick, domain });
  let openedTotal = 0;
  let costTotal = 0;
  const cards = [];
  try {
    const call = await buddyCall(account, "GET", "/activity/growth/buddy/quota");
    if (!call.ok) return failure(call, "开盒额度查询");
    const quota = call.data || {};
    let affordable = Math.max(0, Number(quota.affordable) || 0);
    let balance = Math.max(0, Number(quota.balance) || 0);
    const cost = Math.max(1, Number(quota.cost_per_open) || 10);
    const maxOpen = quota.max_open_count == null ? affordable : Math.max(0, Number(quota.max_open_count) || 0);
    for (let round = 0; round < 50; round += 1) {
      const count = Math.min(affordable, maxOpen, Math.floor(balance / cost));
      if (count <= 0) {
        if (openedTotal > 0) break;
        return { outcome: "skipped", message: `当前不可开盒（可开 ${affordable} 次，能量 ${balance}/${cost}）`, credit: 0, energy: 0 };
      }
      await sleep(WRITE_GAP_MS);
      const opened = await buddyCall(account, "POST", "/activity/growth/buddy/open", { count });
      if (!opened.ok) {
        const failed = failure(opened, "开盒");
        return { ...failed, energy: -costTotal, opened: openedTotal, message: `${failed.message}${openedTotal ? `；此前已开 ${openedTotal} 个` : ""}` };
      }
      const results = Array.isArray(opened.data?.results) ? opened.data.results : [opened.data?.result || opened.data || {}];
      for (const card of results) {
        const name = String(card?.name || card?.buddy?.name || "新 Buddy");
        const rarity = String(card?.rarity || card?.buddy?.rarity || "");
        cards.push(`${name}${rarity ? `（${rarity}）` : ""}`);
      }
      openedTotal += count;
      costTotal += count * cost;
      affordable -= count;
      balance -= count * cost;
    }
    const summary = cards.length <= 5 ? cards.join("、") : `${cards.slice(0, 5).join("、")} 等 ${cards.length} 个`;
    return {
      outcome: "done",
      message: `已开完全部可开盲盒，共 ${openedTotal} 个${summary ? `：${summary}` : ""}，消耗 ${costTotal} energy`,
      credit: 0,
      energy: -costTotal,
      opened: openedTotal,
    };
  } catch (err) {
    return { outcome: "failed", message: String(err?.message || err), credit: 0, energy: -costTotal, opened: openedTotal };
  }
}
