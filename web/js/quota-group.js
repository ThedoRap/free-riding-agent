/**
 * 批量同类配额维度的合并（纯函数，零依赖，可单元测试）
 *
 * ── 为什么需要它（task-15 steps-2，生产实测）
 * codebuddy-cn 的一个账号能返回 **45–71 个配额维度**：
 *   Total Points / Monthly / Bonus Pack 1 … Bonus Pack 65
 * 「65 个 Bonus Pack 逐条显示」对用户没有意义 —— 读完 65 行
 * 「Bonus Pack 42 · 100 点 · 到期 11-13」还是不知道「我总共还能用多少」。
 * 有用的信息只有三件：总数、已用、最近到期。
 *
 * ── 判定用「结构特征」，不用「名字特征」
 * 靠名字模式（如 /Bonus Pack/）判断是不可靠的：下次某渠道有「Tier 1..5」
 * 这类分级配额也会被误合并。所以四条全部满足才合并：
 *   ① 同族数量 ≥ 8（少于 8 项逐条显示更清楚）
 *   ② 去掉尾部数字后的族名一致（"Bonus Pack 1..65" → 族名 "Bonus Pack"）
 *   ③ 每项 total 相同（允许 10% 容差；不同说明是不同配额，不能合并）
 *   ④ 每项 used 比例结构一致（都接近空 / 都接近满 / 或彼此差距很小）
 * 任一条不满足 → 退回逐条显示，行为与该函数不存在时完全一致。
 *
 * ── 为什么放在前端
 * 后端返回原始配额是对的（一份数据多种用途）。分组是纯展示决策，
 * 放前端才能在改口径时不动 API 契约。
 */

/** 去掉名字结尾的序号：`Bonus Pack 12` → `Bonus Pack`；`Tier12` → `Tier` */
function familyOf(name) {
  const trimmed = String(name ?? "").trim();
  // 结尾的「空格/连字符/下划线 + 数字」或「直接数字」
  const m = /^(.*?)(?:\s*[-_#]?\s*)(\d+)$/.exec(trimmed);
  if (!m || !m[1].trim()) return { family: trimmed, index: null };
  return { family: m[1].trim(), index: Number(m[2]) };
}

/** 配额项的已用比例（0..1）。无 total 时返回 null。 */
function usedRatio(q) {
  const total = Number(q?.total);
  if (!Number.isFinite(total) || total <= 0) {
    // 百分比轴：total 恒 100，used 即已用百分比
    if (q?.percent && q?.used != null) {
      return Math.max(0, Math.min(1, Number(q.used) / 100));
    }
    return null;
  }
  const used = Math.max(0, Number(q?.used) || 0);
  return Math.max(0, Math.min(1, used / total));
}

/**
 * @param {Array<{name: string, q: object}>} rows  原始配额行（name 是维度名）
 * @param {object} [opts]
 * @param {number} [opts.minBatchSize=8]     最小同族数量
 * @param {number} [opts.totalTolerance=0.1] total 相对差容差
 * @param {number} [opts.usedTolerance=0.15] used 比例彼此允许的最大差
 * @returns {{singles: Array, batches: Array}}
 */
export function groupQuotaRows(rows, {
  minBatchSize = 8,
  totalTolerance = 0.1,
  usedTolerance = 0.15,
} = {}) {
  const list = Array.isArray(rows) ? rows : [];
  /** @type {Map<string, Array>} */
  const byFamily = new Map();

  for (const row of list) {
    // ── 聚合行兜底（即便调用方忘了过滤）
    // Total Points / 累计消耗 是「总余额行」，不是一项配额。
    // 它们不带数字后缀，本来会进 singles，但语义上不该出现在配额条里。
    if (typeof row?.name === "string" && (row.name === "Total Points" || row.name === "累计消耗")) {
      continue;
    }
    const { family, index } = familyOf(row?.name);
    if (index === null) {
      // 没有数字后缀 → 一定是单条（Monthly / Weekly / Rolling …）
      byFamily.set(`__single__${row?.name}`, [{ ...row, __single: true }]);
      continue;
    }
    if (!byFamily.has(family)) byFamily.set(family, []);
    byFamily.get(family).push(row);
  }

  const singles = [];
  const batches = [];

  for (const [key, group] of byFamily) {
    // 无数字后缀的单条
    if (key.startsWith("__single__")) {
      singles.push(...group);
      continue;
    }
    // ① 数量门槛
    if (group.length < minBatchSize) {
      singles.push(...group);
      continue;
    }
    // ③ total 一致性
    const totals = group.map((r) => Number(r?.q?.total));
    const hasTotal = totals.every((x) => Number.isFinite(x) && x > 0);
    if (!hasTotal) {
      singles.push(...group);
      continue;
    }
    const tMin = Math.min(...totals);
    const tMax = Math.max(...totals);
    if (tMax > 0 && (tMax - tMin) / tMax > totalTolerance) {
      singles.push(...group);
      continue;
    }
    // ④ used 结构一致
    const ratios = group.map((r) => usedRatio(r?.q));
    if (ratios.some((x) => x === null)) {
      singles.push(...group);
      continue;
    }
    const nearEmpty = ratios.every((x) => x <= 0.1);
    const nearFull = ratios.every((x) => x >= 0.9);
    const tight = Math.max(...ratios) - Math.min(...ratios) <= usedTolerance;
    if (!(nearEmpty || nearFull || tight)) {
      singles.push(...group);
      continue;
    }

    // 全部满足 → 合并
    const total = Math.round(tMax);
    // ── used 求和只在「全是绝对值轴」时做
    // percent:true 时 q.used 是「已用百分比」（total 恒 100），
    // 65 项各 100% 求和 = 6500% 是废数。这种情况改为报「N 项 · 已用满 M 项」。
    const allAbsolute = group.every((r) => !r?.q?.percent);
    const fullCount = group.filter((r) => {
      const raw = Number(r?.q?.used);
      if (!Number.isFinite(raw)) return false;
      const tot = Number(r?.q?.total);
      return r?.q?.percent ? raw >= 100 : (Number.isFinite(tot) && tot > 0 ? raw >= tot : false);
    }).length;
    const used = allAbsolute
      ? Math.round(group.reduce((a, r) => a + (Number(r?.q?.used) || 0), 0))
      : null;   // null = 不可求和，调用方据此改文案
    // 最近到期：取 resetAt 最小且在未来；都过期则取最大
    const now = Date.now();
    const dates = group
      .map((r) => {
        const raw = r?.q?.resetAt;
        if (!raw) return null;
        const n = Number(raw);
        const parsed = Number.isFinite(n) ? n : Date.parse(raw);
        if (!Number.isFinite(parsed)) return null;
        return parsed > 0 && parsed < 100_000_000_000 ? parsed * 1000 : parsed;
      })
      .filter(Boolean);
    const future = dates.filter((d) => d > now);
    const nextExpire = future.length ? Math.min(...future) : (dates.length ? Math.max(...dates) : null);

    batches.push({
      label: key,
      count: group.length,
      total,
      used,                                    // null = 含百分比成员，不可求和
      remaining: used === null ? null : Math.max(0, total - used),
      fullCount,                               // 已用满的成员数（绝对值或百分比口径都算）
      percentMode: !allAbsolute,               // 是否为百分比轴
      nextExpire,
      members: group,
    });
  }

  return { singles, batches };
}
