import { readRequests, summarizeRequests, listLoggedFamilies } from "../../gateway/request-log.js";

/** 从查询串里取时间范围（YYYY-MM-DD 或 YYYY-MM-DD HH:MM）。 */
function timeRange(searchParams) {
  return {
    from: searchParams.get("from") || null,
    to: searchParams.get("to") || null,
  };
}

/** GET /api/logs?limit=&offset=&family=&status=&statusClass=&model=&from=&to= */
export async function logsHandler(params, ctx, body, req, res, searchParams) {
  const limit = Math.max(1, Math.min(500, Number(searchParams.get("limit")) || 50));
  const offset = Math.max(0, Number(searchParams.get("offset")) || 0);
  const { rows, total } = await readRequests({
    limit,
    offset,
    family: searchParams.get("family") || null,
    status: searchParams.get("status") || null,
    statusClass: searchParams.get("statusClass") || null,
    model: searchParams.get("model") || null,
    group: searchParams.get("group") || null,
    keyId: searchParams.get("keyId") || null,
    accountId: searchParams.get("accountId") || null,
    ...timeRange(searchParams),
  });
  return { ok: true, data: { logs: rows, count: rows.length, total, limit, offset } };
}

/**
 * GET /api/logs/report?range=7d|30d|90d|all 或 ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * 长期报表：热力图、按日趋势、区间汇总、连续使用天数。
 * 数据来自**按日聚合**（`request-daily.json`），与明细日志寿命解耦 ——
 * 明细被清理后历史曲线仍在，不会出现空洞。
 *
 * from/to 优先于 range：页面只有一个时间控件（预设/自定义日期），明细、统计、
 * 报表三处共用同一区间——此前报表自带一套 7d/30d tabs，跟顶部日期筛选各说各话。
 */
export async function reportHandler(params, ctx, body, req, res, searchParams) {
  const range = String(searchParams.get("range") || "30d").trim();
  const fromParam = String(searchParams.get("from") || "").trim();
  const toParam = String(searchParams.get("to") || "").trim();
  const {
    readDailyStats,
    buildHeatmap,
    buildStreak,
    buildDailyTrend,
    summarizeRange,
    localDateKey,
  } = await import("../../gateway/daily-stats.js");

  const daily = await readDailyStats();
  const today = new Date();
  const RANGE_DAYS = { "7d": 7, "30d": 30, "90d": 90 };
  const days = RANGE_DAYS[range] || 0;

  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  let fromDate = ISO.test(fromParam) ? new Date(`${fromParam}T00:00:00`) : null;
  let toDate = ISO.test(toParam) ? new Date(`${toParam}T00:00:00`) : null;
  if (!fromDate) {
    if (days > 0) {
      fromDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      fromDate.setDate(fromDate.getDate() - (days - 1));
    } else {
      // all：从最早一条聚合记录开始（没有记录时退化成今天）
      const keys = Object.keys(daily).sort();
      const first = keys[0];
      fromDate = first
        ? new Date(`${first}T00:00:00`)
        : new Date(today.getFullYear(), today.getMonth(), today.getDate());
    }
  }
  if (!toDate || toDate > today) toDate = today;
  if (fromDate > toDate) fromDate = toDate;

  const summary = summarizeRange(daily, fromDate, toDate);
  return {
    ok: true,
    data: {
      range: ISO.test(fromParam) ? "custom" : range,
      startDate: localDateKey(fromDate),
      endDate: localDateKey(toDate),
      ...summary,
      // 热力图固定 365 天（与 range 解耦，与参考实现同口径）
      heatmap: buildHeatmap(daily, today),
      // 「今天还没请求不算断」—— 凌晨打开报表时与直觉一致
      streak: buildStreak(daily, today),
      dailyTrend: buildDailyTrend(daily, fromDate, toDate),
    },
  };
}

/** GET /api/logs/stats：当前过滤条件下的用量汇总（不受分页影响）。 */
export async function statsHandler(params, ctx, body, req, res, searchParams) {
  const [stats, families] = await Promise.all([
    summarizeRequests({
      family: searchParams.get("family") || null,
      status: searchParams.get("status") || null,
      statusClass: searchParams.get("statusClass") || null,
      model: searchParams.get("model") || null,
      group: searchParams.get("group") || null,
      keyId: searchParams.get("keyId") || null,
      accountId: searchParams.get("accountId") || null,
      ...timeRange(searchParams),
    }),
    listLoggedFamilies(),
  ]);
  return { ok: true, data: { ...stats, families } };
}
