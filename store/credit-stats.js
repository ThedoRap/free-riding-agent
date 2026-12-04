/**
 * 积分消耗统计的**纯函数口径**（2026-11-20）。
 *
 * 与 credit-daily-store.js 分开放的理由：那个文件负责落盘（IO），这里只做
 * 数字运算。纯函数才能被 check-regression 的 pure 档直接测 —— 而这条需求的
 * 正确性全在「怎么算消耗、怎么分单位」上，锁不住就等于没做。
 *
 * ── ★ 核心约束 1：积分与 token 是两种单位，绝不能相加
 *   有余额口径的渠道，消耗是**积分**；只有 token 的渠道，消耗是**token 数**。
 *   第一版把两者相加得到 total=166060 —— 那个数既不表示积分也不表示 token。
 *   所以 summary 返回两组互相独立的数据，各有自己的总量与饼图。
 *
 * ── ★ 核心约束 2：快照按账号存，按 family 汇总消耗
 *   同 family 多账号（本机实测 2105 个 ollama 账号、9 个 family 含多 provider）
 *   必须各算各的：每账号自己 first−latest，再把各账号的消耗相加。
 *   绝不能「整个 family 一个 first、一个 latest」—— 那算的是
 *   「账号 A 的余额减账号 B 的余额」，实测会凭空造出 4700 的假消耗。
 */

/**
 * 单个账号的消耗（快照口径）。返回 null 表示这条快照无效/无消耗。
 * @param {object} snap { first, latest, dailyReset? }
 */
function accountSpend(snap) {
  if (!snap || typeof snap !== "object") return null;
  const first = Number(snap.first);
  const latest = Number(snap.latest);
  if (!Number.isFinite(first) || !Number.isFinite(latest)) return null;
  const diff = first - latest;
  return {
    spent: diff > 0 ? diff : 0,
    // 余额变多：每日刷新 / 充值 / 换号。计 0 并标记，不做负数。
    suspicious: diff < 0,
    dailyReset: snap.dailyReset === true,
  };
}

/**
 * 一个 family 某天的消耗（把所有账号的快照各自差分后相加）。
 *
 * @param {object} snapshotsByAccount {accountId: {first, latest, ...}}
 * @returns {{spent:number, accountCount:number, suspicious:boolean, dailyReset:boolean,
 *            first:number|null, latest:number|null}}
 *   first/latest 是**各账号首末余额之和**，只为明细行展示「余额 5000 → 4200」用；
 *   消耗本身是逐账号差分的累加，不是 (sum first - sum latest) 的简化
 *   —— 后者在某个账号余额回升时会算出负贡献，与「回升计 0」的口径不一致。
 */
export function familySnapshotSpend(snapshotsByAccount) {
  let spent = 0;
  let firstSum = 0;
  let latestSum = 0;
  let accountCount = 0;
  let suspicious = false;
  let dailyReset = false;

  for (const snap of Object.values(snapshotsByAccount || {})) {
    const one = accountSpend(snap);
    if (!one) continue;
    accountCount += 1;
    spent += one.spent;
    firstSum += Number(snap.first);
    latestSum += Number(snap.latest);
    if (one.suspicious) suspicious = true;
    if (one.dailyReset) dailyReset = true;
  }
  if (accountCount === 0) return null;
  return {
    spent: round2(spent),
    accountCount,
    suspicious,
    dailyReset,
    first: round2(firstSum),
    latest: round2(latestSum),
  };
}

/**
 * 单渠道某天的消耗与来源（兼容入口，测试与内部复用）。
 *
 * 优先级：有快照且（有消耗或余额回升，或无 token）→ 用快照（单位 credit）；
 * 快照无消耗（spent===0 且 !suspicious）但有 token（如 MiniMax 走 5h/周窗口、备用积分不动）→ 回退 token（单位 token）。
 * 两者并存且快照有消耗时**只取快照**，不相加。
 *
 * @param {object} day 一天的完整数据（v2 形状）
 * @param {string} family
 */
export function familySpend(day, family) {
  const snapshots = day?.snapshots?.[family];
  const snap = familySnapshotSpend(snapshots);
  const tokenSlot = day?.tokens?.[family];
  const tokens = Number(tokenSlot?.tokens) || 0;

  if (snap && (snap.spent > 0 || snap.suspicious || tokens <= 0)) {
    return {
      unit: "credit",
      spent: snap.spent,
      source: "snapshot",
      tokens,
      first: snap.first,
      latest: snap.latest,
      accountCount: snap.accountCount,
      dailyReset: snap.dailyReset,
      suspicious: snap.suspicious,
    };
  }
  if (tokens > 0) {
    return {
      unit: "token",
      spent: tokens,
      source: "tokens",
      tokens,
      first: null,
      latest: null,
      accountCount: 0,
      dailyReset: false,
      suspicious: false,
    };
  }
  return {
    unit: "none", spent: 0, source: "none", tokens: 0,
    first: null, latest: null, accountCount: 0,
    dailyReset: false, suspicious: false,
  };
}

/**
 * 区间汇总：把多天同渠道的消耗相加，**按单位分成两组**。
 *
 * @returns {{
 *   credits: {rows:Array, total:number},
 *   tokens:  {rows:Array, total:number},
 *   suspiciousFamilies: number,   // 按 family 去重，不是按「天×渠道」
 *   dailyResetFamilies: number,
 *   hasAny: boolean
 * }}
 */
export function summarizeCreditDays(days) {
  const creditMap = new Map();
  const tokenMap = new Map();
  // 用 Set 去重：同一个渠道连续 7 天余额回升，是 1 个渠道，不是 7 个
  const suspiciousSet = new Set();
  const dailyResetSet = new Set();

  for (const day of days || []) {
    const families = new Set([
      ...Object.keys(day?.snapshots || {}),
      ...Object.keys(day?.tokens || {}),
    ]);
    for (const family of families) {
      const one = familySpend(day, family);
      if (one.unit === "none") continue;

      const map = one.unit === "credit" ? creditMap : tokenMap;
      const acc = map.get(family) || {
        family,
        spent: 0,
        tokens: 0,
        suspicious: false,
        dailyReset: false,
        first: null,
        latest: null,
        accountCount: 0,
      };
      acc.spent += one.spent;
      acc.tokens += one.tokens;
      acc.accountCount = Math.max(acc.accountCount, one.accountCount || 0);
      if (one.suspicious) {
        acc.suspicious = true;
        suspiciousSet.add(family);
      }
      if (one.dailyReset) {
        acc.dailyReset = true;
        dailyResetSet.add(family);
      }
      // 区间内：first 取最早一天、latest 取最新一天（明细行展示轨迹用）
      if (one.first !== null && one.first !== undefined) {
        if (acc.first === null) acc.first = one.first;
        acc.latest = one.latest;
      }
      map.set(family, acc);
    }
  }

  const finish = (map) => {
    const rows = [...map.values()]
      .map((row) => ({ ...row, spent: round2(row.spent) }))
      .filter((row) => row.spent > 0)
      .sort((a, b) => b.spent - a.spent);
    return { rows, total: round2(rows.reduce((sum, row) => sum + row.spent, 0)) };
  };

  const credits = finish(creditMap);
  const tokens = finish(tokenMap);

  return {
    credits,
    tokens,
    suspiciousFamilies: suspiciousSet.size,
    dailyResetFamilies: dailyResetSet.size,
    hasAny: credits.rows.length > 0 || tokens.rows.length > 0,
  };
}

function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}
