import { localDayKey, readCreditRange, pruneCreditDays } from "../../store/credit-daily-store.js";
import { summarizeCreditDays } from "../../store/credit-stats.js";
import { providerMeta } from "../../accounts/providers.js";

/**
 * GET /api/credit-stats?range=today|yesterday|7d|30d|all
 *
 * 各渠道的**积分消耗**（另有 token 组，单位不同、分开返回）。
 *
 * ── 区间口径与调用记录页完全一致
 *   today / yesterday / 7d / 30d / all —— 同一个 presetRange 语义
 *   （7d = 含今天共 7 天，30d = 含今天共 30 天）。这样用户在两个页面之间
 *   切换时看到的「近 7 天」是同一个区间。
 *
 * ── 数据从功能上线那天开始积累
 *   采集是 2026-11-20 上线的，历史日没有文件。所以早期区间会显示
 *   「数据从 X 起」（firstDay 由实际存在的最早文件决定），而不是「0 消耗」。
 *
 * ── 为什么不在这里触发额度查询
 *   查询是逐个账号打上游（线上实测 1.5–4.3s），放进统计接口会让这个接口同样慢，
 *   而它只是画个图。快照由额度页/账号页的正常查询写入，统计只读已有数据。
 *   代价是「没打开过额度页就还没有数据」，这在 hasData 里如实体现。
 */

const PRESETS = new Set(["today", "yesterday", "7d", "30d", "all"]);

function presetRange(preset) {
  const today = new Date();
  const daysAgo = (n) => {
    const d = new Date(today);
    d.setDate(d.getDate() - n);
    return d;
  };
  switch (preset) {
    case "today": return { from: localDayKey(today), to: localDayKey(today) };
    case "yesterday": { const y = daysAgo(1); return { from: localDayKey(y), to: localDayKey(y) }; }
    case "7d": return { from: localDayKey(daysAgo(6)), to: localDayKey(today) };
    case "30d": return { from: localDayKey(daysAgo(29)), to: localDayKey(today) };
    default: return { from: "", to: "" };
  }
}

/** 给一组 row 补上渠道显示名（未知 family 原样返回，不吞掉） */
function withLabels(rows) {
  return rows.map((row) => {
    const meta = providerMeta(row.family);
    return {
      ...row,
      label: meta?.label || row.family,
      familyLabel: meta?.family || row.family,
    };
  });
}

export async function statsHandler(query = {}) {
  const range = String(query.range || "today");
  const preset = PRESETS.has(range) ? range : "today";

  // 超期清理：每次调用都跑（内部按天节流）。
  // 第一版只在 range=all 时清 —— 从不点「全部」的用户永远不清理旧文件。
  await pruneCreditDays().catch(() => 0);

  let { from, to } = presetRange(preset);
  if (preset === "all") {
    // 「全部」= 往前探到保留上限，由实际存在的文件决定真正起止
    const start = new Date();
    start.setDate(start.getDate() - 399);
    from = localDayKey(start);
    to = localDayKey(new Date());
  }

  const days = await readCreditRange(from, to);
  const existing = days.filter((d) => d && (
    Object.keys(d.snapshots || {}).length > 0 || Object.keys(d.tokens || {}).length > 0
  ));

  const summary = summarizeCreditDays(existing);

  return {
    ok: true,
    data: {
      range: preset,
      from,
      to,
      firstDay: existing.length > 0 ? existing[0].day : null,
      lastDay: existing.length > 0 ? existing[existing.length - 1].day : null,
      daysWithData: existing.length,
      /**
       * 两组数据单位不同，**分开返回、前端分开画**：
       *   credits —— 积分（来自余额快照差分，可信）
       *   tokens  —— token 当量（该渠道没有积分口径时的兜底，不是积分）
       * 把它们加在一起得到的数既不表示积分也不表示 token。
       */
      credits: { rows: withLabels(summary.credits.rows), total: summary.credits.total },
      tokens: { rows: withLabels(summary.tokens.rows), total: summary.tokens.total },
      suspiciousFamilies: summary.suspiciousFamilies,
      dailyResetFamilies: summary.dailyResetFamilies,
      // 前端据此区分「今天真的没花积分」和「还没有任何统计」
      hasData: summary.hasAny,
    },
  };
}
