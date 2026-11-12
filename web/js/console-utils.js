/**
 * 控制台三页的纯函数（C4 批 4）
 *
 * ── 为什么抽出来
 * tasks-logs / tasks-schedule / system-logs 三页共用这几个判定：
 *   状态分组、状态色调、触发器文案、任务名、筛选匹配、终端级别过滤、时间换算
 *
 * 抽成纯函数 → 可用 Node 单测（无需浏览器）。
 * 这轮所有「靠浏览器验证」的地方都出过对象定位错误；纯函数没有这个风险
 * （参数就是对象，不需要 querySelector）。
 *
 * ── 重点测的四个（Lead 要求）
 *   statusGroup   状态分组口径必须与后端一致
 *   matches       筛选条件组合是 AND 还是 OR
 *   levelMatches  终端级别过滤的包含关系
 *   toMinutes/fromMinutes  往返一致
 */

/**
 * 状态分组。
 *
 * ★ 口径必须与后端 /api/console 的 status 字段一致：
 *   success / ok / signed / done  → success（签到成功也算）
 *   failed / error / fail          → failed
 *   skipped / skip                 → skipped
 *   quota-exhausted                → failed（额度耗尽也是失败，需排查）
 *   inactive / unconfirmed         → failed（账号不可用 / 未确认，需要人工处理）
 *   其它（含空）                    → other
 *
 * ★ 后三类是 zcode-borrow 的状态语义：如果不归进 failed，前端会显示成
 *   「配置异常」色的 other 档，用户看不出问题是「额度没了」还是「账号没激活」。
 */
export function statusGroup(status) {
  const s = String(status ?? "").toLowerCase();
  if (!s) return "other";
  if (["success", "ok", "signed", "done", "healthy"].includes(s)) return "success";
  if (["failed", "error", "fail", "unhealthy", "quota-exhausted", "inactive", "unconfirmed"].includes(s)) return "failed";
  if (["skipped", "skip"].includes(s)) return "skipped";
  return "other";
}

/** 状态 → pill 色调 class */
export function statusTone(status) {
  const g = statusGroup(status);
  if (g === "success") return "pill-healthy";
  if (g === "failed") return "pill-unreachable";
  if (g === "skipped") return "pill-misconfigured";
  return "pill-unknown";
}

/** 触发器文案 */
export function triggerLabel(trigger) {
  const t = String(trigger ?? "");
  if (t === "schedule") return "定时";
  if (t === "manual") return "手动";
  if (t === "startup") return "启动";
  if (t === "retry") return "重试";
  return t || "—";
}

/** 任务名（schedule 表里有 label 就用 label，否则用 key） */
export function taskLabel(key, schedule) {
  const k = String(key ?? "");
  if (!k) return "—";
  const hit = (schedule || []).find?.((row) => row.key === k || row.id === k);
  return hit?.label || hit?.name || k;
}

/**
 * 筛选匹配。
 *
 * ★ 多条件之间是 **AND**（全部命中才算命中）；
 *   同一条件内部的多值（如 status 支持 success/failed）是 **OR**。
 *   任一条件为 "all" 或空 → 该条件不参与过滤。
 */
export function matches(row, s) {
  const r = row || {};
  const st = s || {};
  if (st.provider && st.provider !== "all" && String(r.provider || "") !== String(st.provider)) return false;
  if (st.task && st.task !== "all" && String(r.task || "") !== String(st.task)) return false;
  if (st.trigger && st.trigger !== "all" && String(r.trigger || "") !== String(st.trigger)) return false;
  if (st.statusClass && st.statusClass !== "all") {
    // ★ 状态筛选按「分组」比，这样 success 一档能同时命中 ok / signed / done
    if (statusGroup(r.status) !== String(st.statusClass)) return false;
  }
  return true;
}

/**
 * 终端日志级别过滤。
 *
 * ★ 包含关系（由松到紧）：all ⊃ debug ⊃ info ⊃ warn ⊃ error
 *   选 warn → 显示 warn + error（更严重的）
 *   选 error → 只显示 error
 *   fatal 视为比 error 更严重，error 档要包含 fatal
 */
const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3, fatal: 4 };

export function levelMatches(level, filter) {
  const f = String(filter ?? "all").toLowerCase();
  if (f === "all" || !f) return true;
  const lv = String(level ?? "info").toLowerCase();
  const lvRank = LEVEL_RANK[lv] ?? LEVEL_RANK.info;
  const fRank = LEVEL_RANK[f] ?? -1;
  if (fRank < 0) return true;          // 未知过滤档 → 不过滤
  return lvRank >= fRank;              // 更严重的都显示
}

/** "08:30" → 510；非法 → null */
export function toMinutes(value) {
  const str = String(value ?? "").trim();
  if (!str) return null;
  const parts = str.split(":");
  if (parts.length !== 2) return null;
  const [hs, ms] = parts;
  // ★ 必须显式检查空串：Number("") === 0，所以 ":30" 会被算成 0 分 30 秒
  //   → h=0 通过范围检查 → 返回 30，而不是 null（实测踩到）
  if (!hs || !ms) return null;
  if (!/^\d{1,2}$/.test(hs) || !/^\d{1,2}$/.test(ms)) return null;
  const h = Number(hs);
  const m = Number(ms);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/** 510 → "08:30"（自动按 1440 取模，负数也能归一） */
export function fromMinutes(total) {
  const n = Number(total);
  if (!Number.isFinite(n)) return "";
  const normalized = ((Math.round(n) % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
