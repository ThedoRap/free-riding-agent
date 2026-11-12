/**
 * 模型目录的纯函数（C4 批 2 —— 从 pages/models.js 抽出）
 *
 * ── 为什么抽出来
 * 这 5 个函数是**纯函数**（输入 → 输出，不碰 DOM、不碰网络、不碰 store）：
 *   isFreeModel / hasRate / modelTagKeys / sortModels / rateCoverage / matches
 *
 * 抽出来就能用 Node 单测（无需浏览器）。这轮所有「靠浏览器验证」的地方
 * 都出过问题（时序、选择器隔离、mock 信封），纯函数单测是最可靠的验证方式。
 *
 * ── 抽的代价
 * 旧 models.js 里 TAG_DEFS 与这些函数同文件，抽出后 models.js 要 import。
 * 但收益是：排序规则、免费判定、标签匹配、覆盖率口径都能被单测锁住 ——
 * 这几条正是历史上反复出问题的（「未公布倍率不能混进最便宜」「免费与付费档互斥」）。
 */

/** 「免费」判定（目录里已有的免费标记，不另造口径）
 *   · nightFree      夜间免费窗口（如 hy4-preview 23:00–08:00）
 *   · 名称带「免费」  OpenCode/Poolside 等直接在模型名里标（"… (免费)"）
 *   · id 带 `:free`   OpenRouter 风格
 *   · isFree === true 上游显式标记（monkeycode 的 is_free 等）
 *   · rateMultiplier === 0  零倍率计费（hy3 等，不扣额度）
 *   · 任一 channel 是 zcode-start-plan 或倍率 0
 */
export function isFreeModel(model) {
  if (!model) return false;
  if (model.nightFree) return true;
  if (/免费/i.test(model.name || "")) return true;
  if (/:free/i.test(model.id || "") || /:free/i.test(model.fullId || "")) return true;
  if (model.isFree === true) return true;
  if (model.rateMultiplier === 0) return true;
  return (model.channels || []).some(
    (c) => c.provider === "zcode-start-plan" || c.rateMultiplier === 0
  );
}

/** 倍率是否已公布（0 也算已公布）。 */
export function hasRate(model) {
  return model?.rateMultiplier !== undefined && model?.rateMultiplier !== null;
}

/**
 * 标签定义 —— **卡片显示与筛选共用同一份**。
 * ★ 免费与付费档互斥（先判免费，否则才可能是付费档）。
 */
export const TAG_DEFS = Object.freeze([
  { key: "free", label: "免费", match: (m) => isFreeModel(m) },
  { key: "paid", label: "付费档", match: (m) => !isFreeModel(m) && m.paidTier === true },
  { key: "night", label: "夜间免费", match: (m) => Boolean(m.nightFree) },
  { key: "vip", label: "会员专属", match: (m) => m.vipOnly === true },
  { key: "basic-plan", label: "基础会员", match: (m) => m.accessLevel === "basic" },
  { key: "pro-plan", label: "专业会员", match: (m) => m.accessLevel === "pro" },
  { key: "ultra-plan", label: "极致会员", match: (m) => m.accessLevel === "ultra" },
  { key: "locked", label: "未解锁", match: (m) => m.locked === true },
  { key: "rated", label: "已公布倍率", match: (m) => hasRate(m) },
  { key: "unrated", label: "倍率未公布", match: (m) => !hasRate(m) },
  { key: "note", label: "有备注", match: (m) => Boolean(m.desc) },
]);

/** 该模型命中的标签 key 集合（筛选与计数用）。 */
export function modelTagKeys(model) {
  return TAG_DEFS.filter((def) => def.match(model)).map((def) => def.key);
}

/**
 * 排序（**每个渠道内部各自排**，不跨渠道）。
 *
 * ★ 未公布倍率的模型**永远排最后**，不随升降序翻转 ——
 *   它们不可比较，混在「最便宜的前几个」里只会误导。
 */
export function sortModels(models, sortBy) {
  if (!sortBy || sortBy === "default") return models;
  const arr = [...models];
  if (sortBy === "rate-asc" || sortBy === "rate-desc") {
    const dir = sortBy === "rate-asc" ? 1 : -1;
    arr.sort((a, b) => {
      const ra = hasRate(a) ? Number(a.rateMultiplier) : null;
      const rb = hasRate(b) ? Number(b.rateMultiplier) : null;
      if (ra === null && rb === null) return 0;
      if (ra === null) return 1;
      if (rb === null) return -1;
      return (ra - rb) * dir;
    });
  } else if (sortBy === "name") {
    arr.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), "zh-Hans-CN"));
  }
  return arr;
}

/**
 * 倍率覆盖率（当前可见范围）。
 *
 * 「倍率未公布」有两种完全不同的成因：
 *   · 上游确实没给倍率（正常）
 *   · 上游给了、解析器/白名单把它丢了（可修的缺口）
 * 给一个分母，缺口就一眼可见。
 */
export function rateCoverage(models) {
  const considered = models.filter((m) => (m.channels || []).length > 0);
  const known = considered.filter((m) => hasRate(m));
  return { known: known.length, total: considered.length };
}

/** 搜索匹配（id / fullId / name 任一包含 query，忽略大小写）。 */
export function matches(model, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  return `${model.id} ${model.fullId} ${model.name}`.toLowerCase().includes(q);
}

/** 按渠道分组的选项（分组 CRUD 的「渠道 → 模型」两级下拉） */
export function providerOptions(data) {
  const out = [];
  const seen = new Set();
  for (const family of data?.providers || []) {
    for (const channel of family.channels || []) {
      if (seen.has(channel.provider)) continue;
      seen.add(channel.provider);
      const models = (family.models || [])
        .filter((m) => (m.channels || []).some((c) => c.provider === channel.provider))
        .map((m) => ({ id: m.id, name: m.name }));
      // 单渠道 family（自定义渠道 / 大部分内置渠道）family.label 与 channel.label
      // 常常相同，拼「A · A」很蠢；不同才拼。
      const label = family.label === channel.label ? family.label : `${family.label} · ${channel.label}`;
      out.push({ provider: channel.provider, label, models });
    }
  }
  return out;
}

/** 倍率来源说明（OpenCode 渠道特有：live = 实时抓取，bundled = 内置表兜底） */
export function ratesSourceText(item) {
  if (item?.ratesSource === "live") return "；倍率：已实时抓取定价页重算";
  if (item?.ratesSource === "bundled")
    return `；倍率：定价页抓取失败，用内置表兜底${item.ratesError ? `（${item.ratesError}）` : ""}`;
  return "";
}
