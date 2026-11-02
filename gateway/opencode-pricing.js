import { directFetch } from "../net/direct-fetch.js";
import { opencodeGoModels } from "../models/catalog/opencode-go.js";
import { opencodeZenModels } from "../models/catalog/opencode-zen.js";
// 命名空间导入：生成文件可能还是旧版（没有按计划的 RATE_INDEX 导出），
// loadBundledOpenCodeRates 会对缺失的数据给出明确报错，而不是让整个模块加载失败。
import * as generatedRates from "../models/opencode-rates.js";

/**
 * OpenCode 定价页（Go / Zen 两个计划）的实时抓取、解析与倍率计算。
 *
 * 用户要求：**不得把网页价格写死** —— 点「刷新上游模型」时网关必须实时抓取定价页、
 * 对比并自动重算倍率。本模块是唯一的解析/计算实现，两个入口共用：
 *   · 运行时（刷新上游模型）：fetchOpenCodeRates —— 实时抓取优先，失败回落到
 *     models/opencode-rates.js 生成文件（source: "bundled"），并在结果里如实标注。
 *   · CLI（scripts/scrape-opencode-rates.mjs）：fetchOpenCodePricingHtml +
 *     computeOpenCodeRatesFromHtml —— 抓取两个计划、重新生成同一个文件。CLI 侧
 *     **不做**离线兜底：页面抓不到/布局变了就非零退出，绝不静默写假数据。
 *
 * 两个页面的结构（2026-10-27 实测）：
 *   Go  https://opencode.ai/v2/docs/console/go/
 *       · 两张或三张 6 列定价表（Model|Input|Output|Cached Read|Cached Write|Monthly limit），
 *         data-plan-panel 分别为 go / go-plus / go-teams；旧两档页面按文档顺序兼容。
 *       · 一张 4 列 Model→Model ID 映射表（30 行）。
 *   Zen https://opencode.ai/v2/docs/console/models/
 *       · 一张 5 列定价表（同上但无 Monthly limit 列）—— 按量付费，没有计划价；
 *       · 一张 4 列 Model→Model ID 映射表（83 行）；
 *       · 另有弃用日期表（与倍率无关，忽略）。
 *
 * 倍率定义（沿用仓库既有约定：rateMultiplier: 0 = 免费，数值越大越贵）：
 *  1. blendedPerMTok = Input + Output —— 每 1M tokens 的输入/输出按 **1:1 等权**
 *     混合（这是本仓库的计价假设；Cached Read / Cached Write 不计入混合价）。
 *  2. 页面把 Input/Output 标为 Free 的模型 → rateMultiplier: 0（视为免费）。
 *  3. reference = 所有付费模型 blendedPerMTok 的最小值（最便宜的一档）。
 *  4. rateMultiplier = Math.round(blendedPerMTok / reference * 1000) / 1000，
 *     因此最便宜的付费模型恰好是 1，其余都 > 1。
 *  5. monthlyLimitUsd 取 Go 表 Monthly limit（Unlimited → null）；
 *     valueMultiple = monthlyLimitUsd / planPriceUsd（「每 1 美元换回多少官方额度」，
 *     Zen 无计划价 → 恒为 null）。
 *  6. rateMultiplier（套餐轴）用**支付价 / 额度**的倒数方向：planPriceUsd / monthlyLimitUsd。
 *     与全仓库约定一致（数值越大越贵）：付 $10 拿 $80 额度 → 0.125，即「官方价的 12.5%」。
 *     旧实现取 80/10 = 8，在「越大越贵」的口径下会被读成「比官方便宜 8 倍的那个 8」，
 *     方向完全反了（用户实测反馈）。Zen 没有计划价，只能退回 token 单价倍率。
 *  同一模型有分档价（Off-Peak/Peak、短/长上下文档）时，取 blendedPerMTok 最低的一档。
 *
 * 目录匹配（两个计划同一规则）：
 *   主键 = 页面「Model → Model ID」映射表精确命中；回落 = 显示名规范化匹配
 *   （去括号限定词、小写、只留 a-z0-9）+ 确定性生成的显式别名。
 *   查找表只收录**匹配上目录 id** 的定价 key —— 页面上没有目录归属的行
 *  （多数 GPT/Claude/Grok/Gemini/Muse 等）不进查找表，查不到返回 null，不猜。
 *
 * 缓存：进程内 30 分钟 TTL，成功的实时抓取才入缓存；刷新按钮传 { force: true } 绕过。
 * 出站安全：全部走 directFetch（safe-fetch 守卫），与全仓库出站通道约定一致。
 */

export const OPENCODE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 20_000;
/** 进程内缓存 TTL：避免短时间内重复刷新反复打定价页。 */
const CACHE_TTL_MS = 30 * 60 * 1000;

/** 两种定价表头（小写、竖线连接）。 */
const PRICING_HEADER_WITH_LIMIT = "model|input|output|cached read|cached write|monthly limit";
const PRICING_HEADER_PAYG = "model|input|output|cached read|cached write";
/** Model→Model ID 映射表头（两个页面同形）。 */
const ID_MAP_HEADER = "model|model id|endpoint|ai sdk package";
/** Go 页的「Plan | Price | Included usage」计划价表头。 */
const PLAN_HEADER = "plan|price|included usage";
const GO_PANEL_TABLE_NAMES = { go: "Go", "go-plus": "Go Plus", "go-teams": "Go Teams" };
const GO_TABLE_NAMES = Object.values(GO_PANEL_TABLE_NAMES);

const FREE = "free"; // 单元格哨兵：页面写 "Free"

/**
 * 计划描述符。catalogModels 是该计划对应的静态目录（[{id, name}]），用于把
 * 定价行收敛到**有目录归属**的查找 key（与生成文件同一口径）。
 */
export const OPENCODE_PLANS = {
  go: {
    id: "go",
    label: "Go",
    url: "https://opencode.ai/v2/docs/console/go/",
    pricingHeader: PRICING_HEADER_WITH_LIMIT,
    hasMonthlyLimit: true,
    /** 文档顺序里 6 列定价表的名字；新页面另有 Go Teams，旧两档页面仍兼容。 */
    tableNames: ["Go", "Go Plus", "Go Teams"],
    primaryTable: "Go",
    /** Go 计划价（页面「Plan | Price」表写 $10/month）；valueMultiple 的分母。 */
    planPriceUsd: 10,
    minPricingRows: 20,
    minIdMapRows: 20,
    providerId: "opencode-go",
    catalogModels: opencodeGoModels,
  },
  zen: {
    id: "zen",
    label: "Zen",
    url: "https://opencode.ai/v2/docs/console/models/",
    pricingHeader: PRICING_HEADER_PAYG,
    hasMonthlyLimit: false,
    tableNames: ["Zen"],
    primaryTable: "Zen",
    /** 按量付费，没有计划价 → valueMultiple 恒为 null。 */
    planPriceUsd: null,
    minPricingRows: 50,
    minIdMapRows: 50,
    providerId: "opencode-zen",
    catalogModels: opencodeZenModels,
  },
};

export function planDescriptor(plan) {
  const def = OPENCODE_PLANS[plan];
  if (!def) {
    throw new Error(`未知的 OpenCode 计划：${JSON.stringify(plan)}（可选：${Object.keys(OPENCODE_PLANS).join(", ")}）`);
  }
  return def;
}

/* ---------------------------------- HTML 解析 ---------------------------------- */

const ENTITIES = { "&gt;": ">", "&lt;": "<", "&amp;": "&", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

/** 去注释/去标签：先剔除 <del>（划线旧价，取划线后的最终价）与 <small>（注释文字）。 */
function cellText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<del[\s\S]*?<\/del>/gi, "")
    .replace(/<small[\s\S]*?<\/small>/gi, "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&gt;|&lt;|&quot;|&#39;|&nbsp;|&amp;/g, (m) => ENTITIES[m])
    .replace(/\s+/g, " ")
    .trim();
}

/** 价格单元格："$0.15" → 0.15；"-" → null；"Free" → FREE 哨兵。 */
function parsePrice(text, context) {
  if (text === "-") return null;
  if (/^free$/i.test(text)) return FREE;
  const m = text.match(/-?\$?\s*([\d,]+(?:\.\d+)?)/);
  if (!m) throw new Error(`价格单元格解析失败：${JSON.stringify(text)}（${context}）`);
  return Number(m[1].replace(/,/g, ""));
}

/** Monthly limit 单元格："$60" → 60；"Unlimited (limited time)" → null。 */
function parseLimit(text, context) {
  if (/unlimited/i.test(text)) return null;
  const m = text.match(/([\d,]+(?:\.\d+)?)/);
  if (!m) throw new Error(`Monthly limit 单元格解析失败：${JSON.stringify(text)}（${context}）`);
  return Number(m[1].replace(/,/g, ""));
}

function extractTables(html) {
  return [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)].map((m, index) => {
    const table = m[0];
    const panels = [...html.slice(0, m.index).matchAll(/data-plan-panel="([^"]+)"/gi)];
    const planId = panels.at(-1)?.[1] || null;
    const headMatch = table.match(/<thead[^>]*>([\s\S]*?)<\/thead>/i);
    const headers = headMatch
      ? [...headMatch[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((c) => cellText(c[1]).toLowerCase())
      : [];
    const body = table.replace(/<thead[\s\S]*?<\/thead>/i, "");
    const rows = [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) =>
      [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => cellText(c[1]))
    );
    return { index, headers: headers.join("|"), rows, planId };
  });
}

/** 规范化：去括号限定词（"(Off-Peak)"、"（≤ 256K tokens）"）、小写、只留 a-z0-9。 */
export function normalizeModelKey(value) {
  return String(value)
    .replace(/（[^）]*）/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/**
 * 一行是否算「免费」——**任一侧标 Free 即免费**（Input 或 Output）。
 *
 * ── 为什么是「任一侧」而不是「两侧」─────────────────────────
 * 页面上绝大多数免费行是 Input/Output 都写 Free（如 `Big Pickle | Free | Free`），
 * 但 Zen 页有一条**混合行**：`Jev 1.13 | $0.042 | Free`（输入收费、输出免费）。
 * 两种取法会显著改变**整套 Zen 倍率的量纲**，因为免费行不参与 reference：
 *   · 任一侧 Free → 免费：Zen 的 reference = $0.45（GPT 5 Nano），55 个模型按它缩放
 *   · 两侧都 Free 才算免费：Jev 进 reference = $0.042，其余倍率**放大 ~10.7 倍**
 *
 * 取「任一侧」的依据：
 *   1. 「免费」的语义就是**这一行不花钱**：输出免费意味着这条模型可零成本跑推理
 *      （输出通常才是成本大头）。把它算成付费档、还让它当「最便宜基准」，会把
 *      整个 Zen 的基准压到一条用户实际用不到的模型上。
 *   2. 这条规则自本功能引入起就写在两个解析器里（本函数只是把重复定义收拢成一处），
 *      且 Jev 没有对应目录 id、本来就不会出现在面板上 —— 改动它只会平移所有 Zen
 *      模型的显示值，换不来任何可用信息。
 *
 * 注意：Go 与 Zen 的倍率**本就按各自 reference 缩放**（Go 锚 $0.30、Zen 锚 $0.45），
 * 同一共享模型的倍率在两个计划里并不相等（GLM-5.3 = Go 19.333 / Zen 12.889）。
 * 所以倍率**只在同渠道内可比**，排序也只在渠道内做（见模型页 sortModels）。
 *
 * 若将来要改（把 Jev 当付费、只认两侧 Free），只需改这一个函数，见
 * tests/unit/opencode-rates.test.js 里钉住 reference 的两条断言。
 */
export function isFreeRow(input, output) {
  return /free/i.test(String(input)) || /free/i.test(String(output));
}

/**
 * 解析定价表：同时支持 6 列（带 Monthly limit，Go 页）与 5 列（按量付费，Zen 页）。
 * 返回行带 tableName；6 列表按文档顺序命名（Go 页 = ["Go", "Go Plus"]）。
 * @returns {Array<{tableName, name, input, output, cachedRead, cachedWrite, monthlyLimitUsd, isFree, _rowIndex}>}
 */
export function parsePricingTablesHtml(html) {
  const withLimit = [];
  const payg = [];
  for (const table of extractTables(html)) {
    if (table.headers === PRICING_HEADER_WITH_LIMIT) withLimit.push(table);
    else if (table.headers === PRICING_HEADER_PAYG) payg.push(table);
  }

  const rows = [];
  withLimit.forEach((table, tableIndex) => {
    const tableName = table.planId ? GO_PANEL_TABLE_NAMES[table.planId] : GO_TABLE_NAMES[tableIndex];
    if (!tableName) throw new Error(`找到 ${withLimit.length} 张 6 列定价表或未知计划面板 ${table.planId}（支持 Go / Go Plus / Go Teams），页面布局可能变了。`);
    table.rows.forEach((row, rowIndex) => {
      if (row.length !== 6)
        throw new Error(
          `${tableName} 表第 ${rowIndex + 1} 行列数 ${row.length} ≠ 6，页面布局可能变了。行内容：${JSON.stringify(row)}`
        );
      const [model, input, output, cachedRead, cachedWrite, limit] = row;
      const context = `${tableName} · ${model}`;
      rows.push({
        tableName,
        name: model,
        input: parsePrice(input, context),
        output: parsePrice(output, context),
        cachedRead: parsePrice(cachedRead, context),
        cachedWrite: parsePrice(cachedWrite, context),
        monthlyLimitUsd: parseLimit(limit, context),
        isFree: isFreeRow(input, output),
        _rowIndex: rows.length,
      });
    });
  });

  payg.forEach((table) => {
    table.rows.forEach((row, rowIndex) => {
      if (row.length !== 5)
        throw new Error(
          `按量付费表第 ${rowIndex + 1} 行列数 ${row.length} ≠ 5，页面布局可能变了。行内容：${JSON.stringify(row)}`
        );
      const [model, input, output, cachedRead, cachedWrite] = row;
      const context = `Zen · ${model}`;
      rows.push({
        tableName: "Zen",
        name: model,
        input: parsePrice(input, context),
        output: parsePrice(output, context),
        cachedRead: parsePrice(cachedRead, context),
        cachedWrite: parsePrice(cachedWrite, context),
        monthlyLimitUsd: null, // Zen 按量付费，没有 Monthly limit 列
        isFree: isFreeRow(input, output),
        _rowIndex: rows.length,
      });
    });
  });

  // Go 页各档定价表的一致性校验：单价逐行一致，限额随档位提高。
  if (withLimit.length >= 2) {
    const goRows = rows.filter((row) => row.tableName === "Go");
    const sums = new Map([["Go", goRows.reduce((acc, row) => acc + (row.monthlyLimitUsd ?? 0), 0)]]);
    for (const tableName of GO_TABLE_NAMES.slice(1, withLimit.length)) {
      const compareRows = rows.filter((row) => row.tableName === tableName);
      if (goRows.length !== compareRows.length) throw new Error(`Go 与 ${tableName} 定价表行数不同：${goRows.length} vs ${compareRows.length}。`);
      for (let i = 0; i < goRows.length; i++) {
        const a = goRows[i];
        const b = compareRows[i];
        if (normalizeModelKey(a.name) !== normalizeModelKey(b.name))
          throw new Error(`Go 与 ${tableName} 第 ${i + 1} 行模型名不一致：${a.name} vs ${b.name}`);
        for (const field of ["input", "output", "cachedRead", "cachedWrite"]) {
          if (a[field] !== b[field])
            throw new Error(
              `两表单价不一致（${a.name}.${field}）：Go=${JSON.stringify(a[field])} vs ${tableName}=${JSON.stringify(b[field])}`
            );
        }
      }
      sums.set(tableName, compareRows.reduce((acc, row) => acc + (row.monthlyLimitUsd ?? 0), 0));
    }
    // 只用 Go → Go Plus 的限额关系校验旧顺序回退；Teams 的套餐结构不同，不参与递增假设。
    if (!(sums.get("Go") < sums.get("Go Plus")))
      throw new Error(`Go / Go Plus 的 Monthly limit 总和异常：${JSON.stringify(Object.fromEntries(sums))}，无法确认基础档位。`);
  }

  return rows;
}

/**
 * 解析「Model → Model ID」映射表（4 列，两个页面同形）。
 * @returns {{ [displayName: string]: string }}
 */
export function parseModelIdMapHtml(html) {
  const tables = extractTables(html).filter((table) => table.headers === ID_MAP_HEADER);
  if (tables.length === 0)
    throw new Error(`找不到「Model | Model ID | Endpoint | AI SDK Package」映射表，页面布局可能变了。`);
  const map = {};
  for (const row of tables[0].rows) {
    if (row.length !== 4) throw new Error(`映射表行列数 ${row.length} ≠ 4，页面布局可能变了。行内容：${JSON.stringify(row)}`);
    const [displayName, modelId] = row;
    if (!displayName || !modelId) continue; // 空行跳过（结构性占位）
    if (!map[displayName]) map[displayName] = modelId; // 重名保留首个（确定性）
  }
  return map;
}

/** 解析「Plan | Price | Included usage」计划价表 → { [planName]: priceUsd }（Go 页专用）。 */
export function parsePlanPricesHtml(html) {
  const table = extractTables(html).find((t) => t.headers === PLAN_HEADER);
  if (!table) throw new Error(`找不到「Plan | Price | Included usage」计划表，无法核验计划价。`);
  const prices = {};
  for (const row of table.rows) {
    if (row.length !== 3) throw new Error(`计划表行列数 ${row.length} ≠ 3，页面布局可能变了。行内容：${JSON.stringify(row)}`);
    const price = parsePrice(row[1], `计划表 ${row[0]} 行`);
    if (price !== FREE && price != null) prices[row[0]] = price;
  }
  return prices;
}

/* ---------------------------------- 倍率计算 ---------------------------------- */

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

/**
 * 由解析出的定价行 + Model ID 映射表计算倍率。
 *
 * @param {Array} rows parsePricingTablesHtml 的输出（可含多个表）
 * @param {Record<string, string>} modelIdMap parseModelIdMapHtml 的输出
 * @param {{ planPriceUsd?: number|null, primaryTable?: string|null, catalogModels?: Array<{id: string, name?: string}> }} options
 *   - planPriceUsd：主表 valueMultiple 分母（null → valueMultiple 恒为 null）
 *   - planPrices：各档计划价映射，Go Plus / Go Teams 不共用主表价格
 *   - primaryTable：倍率/查找表口径的表名（默认第一张出现的表）
 *   - catalogModels：目录条目。查找表只收录匹配上目录 id 的定价 key（主键 = ID
 *     映射表，回落 = 显示名规范化），页面上没有目录归属的行不进查找表、不猜。
 * @returns {{ rateByKey: Record<string, object>, reference: number, rows: Array, aliases: Record<string,string>, collisions: Array, matchedCatalogIds: Map, byKey: Map }}
 */
export function computeRates(rows, modelIdMap, options = {}) {
  const { planPriceUsd = null, planPrices = {} } = options;
  const primaryTable = options.primaryTable ?? rows[0]?.tableName ?? null;
  const catalogModels = options.catalogModels ?? [];

  const blendedOf = (row) => (row.isFree ? 0 : round((row.input ?? 0) + (row.output ?? 0), 6));
  const primaryRows = rows.filter((row) => row.tableName === primaryTable);
  const secondaryRows = rows.filter((row) => row.tableName !== primaryTable);
  const paid = primaryRows.filter((row) => !row.isFree);
  if (paid.length === 0) throw new Error("定价表里没有任何付费模型行，无法计算 reference。");
  const reference = Math.min(...paid.map(blendedOf));
  if (!(reference > 0)) throw new Error(`reference（付费模型最低混合价）为 ${reference}，应为正数。`);

  // 同一规范化 key 的多档行（Off-Peak/Peak、短/长上下文档）取 blended 最低档。
  const byKey = new Map();
  const collisions = [];
  for (const row of primaryRows) {
    const key = normalizeModelKey(row.name);
    if (!key) throw new Error(`模型行规范化后为空：${JSON.stringify(row.name)}`);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, row);
    } else {
      collisions.push({ key, keep: existing.name, dropped: row.name });
      if (blendedOf(row) < blendedOf(existing)) byKey.set(key, row);
    }
  }

  const rateOf = (row) => {
    const rowPlanPrice = planPrices[row.tableName] ?? planPriceUsd;
    const valueMultiple =
      row.monthlyLimitUsd == null || rowPlanPrice == null
        ? null
        : round(row.monthlyLimitUsd / rowPlanPrice, 2);
    // 套餐轴倍率：支付价 / 额度（越大越贵，与 costMultiplier 同向）。
    const planCostRatio =
      row.monthlyLimitUsd == null || rowPlanPrice == null || !(row.monthlyLimitUsd > 0)
        ? null
        : round(rowPlanPrice / row.monthlyLimitUsd, 3);
    const costMultiplier = row.isFree ? 0 : round(blendedOf(row) / reference, 3);
    return {
      blendedPerMTok: blendedOf(row),
      monthlyLimitUsd: row.monthlyLimitUsd,
      tokenPrices: {
        input: row.input ?? null,
        output: row.output ?? null,
        cachedRead: row.cachedRead ?? null,
        cachedWrite: row.cachedWrite ?? null,
      },
      valueMultiple,
      planCostRatio,
      costMultiplier,
      // 主倍率沿用「越大越贵」：付 $10 拿 $80 额度 → 10/80 = 0.125。
      // 没有计划价的按量付费渠道（Zen）只能退回 token 单价倍率。
      rateMultiplier: row.isFree ? 0 : planCostRatio ?? costMultiplier,
    };
  };

  // Model ID 映射表 → 主键：id 规范化 key → 命中行的显示名规范化 key。
  const idToNameKey = new Map();
  for (const [displayName, modelId] of Object.entries(modelIdMap)) {
    const nameKey = normalizeModelKey(displayName);
    const idKey = normalizeModelKey(modelId);
    if (!nameKey || !idKey) continue;
    if (!byKey.has(nameKey)) continue; // 映射表里的 id 没有定价行：先记下，不代表有价
    if (!idToNameKey.has(idKey)) idToNameKey.set(idKey, nameKey);
  }

  // 目录匹配：主键 = ID 映射表精确命中；回落 = 显示名规范化命中（同时生成显式别名）。
  const aliases = {};
  const matchedCatalogIds = new Map(); // catalog id → 定价行
  for (const entry of catalogModels) {
    if (!entry || typeof entry.id !== "string") continue;
    const idKey = normalizeModelKey(entry.id);
    const nameKey = normalizeModelKey(entry.name);
    if (idToNameKey.has(idKey)) {
      matchedCatalogIds.set(entry.id, byKey.get(idToNameKey.get(idKey)));
      continue;
    }
    if (nameKey && byKey.has(nameKey)) {
      matchedCatalogIds.set(entry.id, byKey.get(nameKey));
      if (!idToNameKey.has(idKey) && !byKey.has(idKey) && idKey) {
        // 目录 id 与页面行名规范化后不一致、但显示名一致（如别名 id deepseek-flash ↔
        // 页面行 DeepSeek-V4.1-Flash）——登记成显式别名，让按 id 的查找也能命中。
        aliases[idKey] = nameKey;
      }
    }
  }

  // 查找表以 Model ID 映射为准，静态目录只用于补充别名与展示信息。
  // 这样上游新增模型即使尚未写入静态目录，也能通过下方映射表获得倍率；
  // 没有映射关系的定价行仍不纳入，避免把无关模型价格猜进去。
  const indexKeys = new Set([
    ...[...matchedCatalogIds].map(([, row]) => normalizeModelKey(row.name)),
    ...idToNameKey.values(),
  ]);
  const rateByKey = {};
  for (const [key, row] of byKey) {
    if (indexKeys.has(key)) rateByKey[key] = rateOf(row);
  }
  for (const [idKey, nameKey] of idToNameKey) {
    if (indexKeys.has(nameKey) && !rateByKey[idKey]) rateByKey[idKey] = rateOf(byKey.get(nameKey));
  }

  const rowsAnnotated = primaryRows.map((row) => {
    const { rateMultiplier, valueMultiple, costMultiplier, planCostRatio } = rateOf(row);
    const matchedIds = [...matchedCatalogIds].filter(([, r]) => r === row).map(([id]) => id);
    return {
      ...row,
      blendedPerMTok: blendedOf(row),
      valueMultiple,
      planCostRatio,
      costMultiplier,
      rateMultiplier,
      catalogIds: matchedIds,
      matched: matchedIds.length > 0,
    };
  });
  // 次表行（Go Plus / Go Teams）：单价已验证与 Go 表逐行一致，倍率相同；
  // Monthly limit / valueMultiple 用各档自己的限额和计划价。目录匹配只按主表做。
  const secondaryAnnotated = secondaryRows.map((row) => ({
    ...row,
    blendedPerMTok: blendedOf(row),
    valueMultiple: rateOf(row).valueMultiple,
    planCostRatio: rateOf(row).planCostRatio,
    costMultiplier: rateOf(row).costMultiplier,
    rateMultiplier: rateOf(row).rateMultiplier,
    catalogIds: [],
    matched: false,
  }));

  return {
    rows: [...rowsAnnotated, ...secondaryAnnotated],
    rateByKey,
    aliases,
    collisions,
    matchedCatalogIds,
    reference,
    byKey,
    idToNameKey,
  };
}

/* --------------------------------- 结果装配 --------------------------------- */

/** 公开行字段："-"/"Free" 一律记 null（FREE 哨兵不外泄），内部标注字段不导出。 */
export function publicRateRow(row) {
  const publicCell = (cell) => (cell === FREE ? null : cell);
  return {
    tableName: row.tableName,
    name: row.name,
    input: publicCell(row.input),
    output: publicCell(row.output),
    cachedRead: publicCell(row.cachedRead),
    cachedWrite: publicCell(row.cachedWrite),
    monthlyLimitUsd: row.monthlyLimitUsd ?? null,
    valueMultiple: row.valueMultiple ?? null,
    planCostRatio: row.planCostRatio ?? null,
    blendedPerMTok: row.blendedPerMTok,
    costMultiplier: row.costMultiplier,
    rateMultiplier: row.rateMultiplier,
  };
}

/** 由查找表 + 别名构造 rateFor（生成文件与实时结果共用同一查找语义）。 */
export function buildRateFor({ rateIndex, aliases = {} }) {
  return (modelIdOrName) => {
    if (typeof modelIdOrName !== "string") return null;
    const key = normalizeModelKey(modelIdOrName);
    if (!key) return null;
    const rate = rateIndex[key] ?? rateIndex[aliases[key]];
    return rate ? { ...rate } : null;
  };
}

/** 验证某计划的页面结构（表数量 / 行数下限 / 映射表规模 / Go 计划价）。 */
function validatePlanPage(planDef, html, pricingRows) {
  const shaped = pricingRows.filter((row) =>
    planDef.hasMonthlyLimit ? planDef.tableNames.includes(row.tableName) : row.tableName === "Zen"
  );
  const tableNames = new Set(shaped.map((row) => row.tableName));
  const validTableSet = planDef.id === "go"
    ? tableNames.size >= 2 && tableNames.size <= planDef.tableNames.length && tableNames.has("Go")
    : tableNames.size === planDef.tableNames.length;
  if (!validTableSet || [...tableNames].some((name) => !planDef.tableNames.includes(name))) {
    throw new Error(
      `${planDef.label} 页定价表形状不符：${planDef.id === "go" ? "支持两档或三档" : `期望 ${planDef.tableNames.length} 张`}（${planDef.tableNames.join(" / ")}），` +
        `实际 ${tableNames.size} 张（${[...tableNames].join(", ") || "无"}），页面布局可能变了。`
    );
  }
  for (const name of tableNames) {
    const count = shaped.filter((row) => row.tableName === name).length;
    if (count < planDef.minPricingRows)
      throw new Error(
        `${planDef.label} 页「${name}」定价表只有 ${count} 行（下限 ${planDef.minPricingRows}），页面布局可能变了。`
      );
  }
  const modelIdMap = parseModelIdMapHtml(html);
  const planPrices = planDef.planPriceUsd != null ? parsePlanPricesHtml(html) : {};
  const idCount = Object.keys(modelIdMap).length;
  if (idCount < planDef.minIdMapRows)
    throw new Error(
      `${planDef.label} 页 Model ID 映射表只有 ${idCount} 行（下限 ${planDef.minIdMapRows}），页面布局可能变了。`
    );
  if (planDef.planPriceUsd != null) {
    for (const tableName of tableNames) {
      const planPrice = planPrices[tableName];
      if (!Number.isFinite(planPrice) || planPrice <= 0)
        throw new Error(`页面缺少 ${tableName} 的有效计划价，不能回退到其它档位价格计算 valueMultiple。`);
      if (tableName === planDef.label && planPrice !== planDef.planPriceUsd)
        throw new Error(
          `页面上 ${planDef.label} 计划价是 $${planPrice}/月，本模块按 $${planDef.planPriceUsd}/月定义 valueMultiple —— 请人工核对后更新。`
        );
    }
  }
  return { modelIdMap, planPrices };
}

/**
 * 抓取一个计划的定价页 HTML（走 directFetch / safe-fetch 守卫）。
 * @param {string} plan "go" | "zen"
 * @param {(url: string, init?: object) => Promise<Response>} [fetchImpl] 测试注入点
 * @returns {Promise<string>}
 */
export async function fetchOpenCodePricingHtml(plan, fetchImpl) {
  const planDef = planDescriptor(plan);
  const doFetch = fetchImpl || ((url, init) => directFetch(url, init));
  let res;
  try {
    res = await doFetch(planDef.url, {
      headers: { "User-Agent": OPENCODE_USER_AGENT, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `抓取 ${planDef.url} 失败（网络/超时）：${error?.cause?.message || error.message}`
    );
  }
  if (!res.ok) throw new Error(`抓取 ${planDef.url} 失败：HTTP ${res.status}`);
  return res.text();
}

/**
 * 从页面 HTML 计算某计划的完整倍率结果（CLI 与运行时共用；布局不符时 throw）。
 * @returns {computeRates 的返回 + { plan, planDef, modelIdMap }}
 */
export function computeOpenCodeRatesFromHtml(html, { plan, catalogModels } = {}) {
  const planDef = planDescriptor(plan);
  const pricingRows = parsePricingTablesHtml(html);
  const { modelIdMap, planPrices } = validatePlanPage(planDef, html, pricingRows);
  const computed = computeRates(pricingRows, modelIdMap, {
    planPriceUsd: planDef.planPriceUsd,
    planPrices,
    primaryTable: planDef.primaryTable,
    catalogModels: catalogModels ?? planDef.catalogModels,
  });
  return { ...computed, plan: planDef.id, planDef, modelIdMap };
}

/* ----------------------------------- 缓存 ----------------------------------- */

const rateCache = new Map(); // plan id → { at, value }

export function clearOpenCodeRatesCache() {
  rateCache.clear();
}

/* -------------------------------- 实时抓取路径 -------------------------------- */

/**
 * 实时抓取一个计划的定价并计算倍率（失败 throw —— 兜底由调用方决定）。
 * 成功结果入进程内缓存（TTL 30 分钟）；{ force: true } 绕过缓存重新抓取。
 * @returns {Promise<{ rateFor, rows, reference, plan, planPriceUsd, fetchedAt, source: "live" }>}
 */
export async function fetchLiveOpenCodeRates({ plan, force = false, fetchImpl, catalogModels } = {}) {
  const planDef = planDescriptor(plan);
  if (!force) {
    const cached = rateCache.get(planDef.id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  }
  const html = await fetchOpenCodePricingHtml(planDef.id, fetchImpl);
  const computed = computeOpenCodeRatesFromHtml(html, { plan: planDef.id, catalogModels });
  const value = {
    rateFor: buildRateFor({ rateIndex: computed.rateByKey, aliases: computed.aliases }),
    rows: computed.rows.map(publicRateRow),
    reference: computed.reference,
    plan: planDef.id,
    planPriceUsd: planDef.planPriceUsd,
    fetchedAt: new Date(),
    source: "live",
  };
  rateCache.set(planDef.id, { at: Date.now(), value });
  return value;
}

/**
 * 从生成文件（models/opencode-rates.js，脚本离线生成）构造同一形状的结果。
 * @returns {{ rateFor, rows, reference, plan, planPriceUsd, fetchedAt: null, source: "bundled" }}
 */
export function loadBundledOpenCodeRates({ plan } = {}) {
  const planDef = planDescriptor(plan);
  const rateIndex = generatedRates.OPENCODE_PLAN_RATE_INDEX?.[planDef.id];
  if (!rateIndex) {
    throw new Error(`内置倍率表没有 ${planDef.label} 计划的数据 —— 请先运行 node scripts/scrape-opencode-rates.mjs 生成。`);
  }
  const aliases = generatedRates.OPENCODE_PLAN_ALIASES?.[planDef.id] ?? {};
  const rows = (generatedRates.OPENCODE_RATE_ROWS ?? []).filter((row) =>
    planDef.tableNames.includes(row.tableName)
  );
  // reference 从行数据重算（与实时口径一致）：付费行（rateMultiplier > 0）最低 blended。
  const paidRows = rows.filter((row) => row.tableName === planDef.primaryTable && row.rateMultiplier > 0);
  const reference = paidRows.length > 0 ? Math.min(...paidRows.map((row) => row.blendedPerMTok)) : 0;
  return {
    rateFor: buildRateFor({ rateIndex, aliases }),
    rows,
    reference,
    plan: planDef.id,
    planPriceUsd: planDef.planPriceUsd,
    fetchedAt: null,
    source: "bundled",
  };
}

/**
 * 刷新入口用的组合路径：实时抓取优先，任何失败（网络/超时/布局变化）回落到
 * 内置生成表，并在结果里如实标注来源 —— 绝不因定价页不可达而抛错。
 * @returns {Promise<{ rateFor, rows, reference, plan, planPriceUsd, fetchedAt, source: "live"|"bundled", error?: string }>}
 */
export async function fetchOpenCodeRates({ plan, force = false, fetchImpl, catalogModels } = {}) {
  const planDef = planDescriptor(plan);
  try {
    return await fetchLiveOpenCodeRates({ plan: planDef.id, force, fetchImpl, catalogModels });
  } catch (error) {
    const bundled = loadBundledOpenCodeRates({ plan: planDef.id });
    return { ...bundled, error: error?.message || String(error) };
  }
}

/* ------------------------------- 生成文件渲染 ------------------------------- */

/**
 * 渲染 models/opencode-rates.js（CLI 专用输出，但本身是纯函数、无副作用）。
 * @param {Array<{ plan: string, computed: object }>} planResults computeOpenCodeRatesFromHtml 的结果，按 go → zen 顺序
 */
export function renderRatesModule(planResults) {
  const byPlan = new Map(planResults.map((item) => [item.plan, item]));
  const go = byPlan.get("go");
  const zen = byPlan.get("zen");
  if (!go || !zen) throw new Error("renderRatesModule 需要 go 与 zen 两个计划的结果。");

  const renderPlan = (item, suffix) => {
    const indexLiteral = Object.keys(item.computed.rateByKey)
      .sort()
      .map((key) => `  ${key}: ${JSON.stringify(item.computed.rateByKey[key])},`)
      .join("\n");
    const aliasLiteral = Object.keys(item.computed.aliases)
      .sort()
      .map((key) => `  ${key}: ${JSON.stringify(item.computed.aliases[key])},`)
      .join("\n");
    return { indexLiteral, aliasLiteral, suffix };
  };
  const goPart = renderPlan(go, "GO");
  const zenPart = renderPlan(zen, "ZEN");

  const goDef = go.computed.planDef;
  const zenDef = zen.computed.planDef;
  const rowsLiteral = [...go.computed.rows, ...zen.computed.rows]
    .map((row) => `  ${JSON.stringify(publicRateRow(row))},`)
    .join("\n");

  return `/**
 * 本文件由 scripts/scrape-opencode-rates.mjs 自动生成 —— **不要手改**。
 * 数据源（两个计划，解析/计算逻辑在 gateway/opencode-pricing.js）：
 *   Go 计划：${goDef.url}
 *     「Go plan — pricing」表（$${goDef.planPriceUsd}/月，本文件的 monthlyLimitUsd / valueMultiple 取自它）
 *     「Go Plus plan — pricing」与「Go Teams plan — pricing」表（单价与 Go 相同，限额和计划价各自独立）
 *   Zen（按量付费）：${zenDef.url}
 *     5 列定价表（Model | Input | Output | Cached Read | Cached Write，无 Monthly limit）
 * 重新生成：node scripts/scrape-opencode-rates.mjs
 * 运行时刷新优先实时抓取同一模块；本文件是**离线兜底**，不是唯一数据源。
 *
 * 倍率定义（沿用仓库既有约定：rateMultiplier: 0 = 免费，数值越大越贵）：
 *  1. blendedPerMTok = Input + Output —— 每 1M tokens 的输入/输出按 **1:1 等权**
 *     混合（这是本仓库的计价假设；Cached Read / Cached Write 不计入混合价）。
 *  2. 页面把 Input/Output 标为 Free 的模型 → rateMultiplier: 0（视为免费）。
 *  3. reference = 各计划内所有付费模型 blendedPerMTok 的最小值（最便宜的一档）。
 *  4. rateMultiplier = Math.round(blendedPerMTok / reference * 1000) / 1000，
 *     因此最便宜的付费模型恰好是 1，其余都 > 1。
 *  5. monthlyLimitUsd 取各档 Go 表的 Monthly limit（Unlimited → null；Zen 恒为 null）；
 *     valueMultiple = monthlyLimitUsd / 对应档位计划价（Zen 无计划价 → null）。
 *  6. rateMultiplier（套餐轴）= 计划价 / monthlyLimitUsd —— 与全仓库「越大越贵」一致：
 *     付 $10 拿 $80 额度 → 0.125（官方价的 12.5%）。Zen 无计划价 → 退回 costMultiplier。
 * 同一模型有分档价（Off-Peak/Peak、短/长上下文档）时，取 blendedPerMTok 最低的一档。
 */

/** 页面定价行原样数据（Go / Go Plus / Go Teams / Zen 四张表）。"-" / "Free" 一律记为 null。 */
export const OPENCODE_RATE_ROWS = [
${rowsLiteral}
];

/** Go 计划价（USD/月），Go 侧 valueMultiple 的分母。Zen 按量付费没有计划价。 */
export const GO_PLAN_PRICE_USD = ${goDef.planPriceUsd};

/** Go 计划：目录 id（含 ID 映射表命中与显式别名）规范化 key → 倍率数据。只收录
 *  匹配上目录 id 的定价 key；页面上没有目录归属的行（多数 Claude/GPT/Grok/Gemini、
 *  免费行等）不在这里 —— 按名字查不到就返回 null，不猜。 */
const RATE_INDEX_GO = {
${goPart.indexLiteral}
};

/** Zen（按量付费）：同上口径，倍率按 Zen 自己的定价表与 reference 计算。 */
const RATE_INDEX_ZEN = {
${zenPart.indexLiteral}
};

const ALIASES_GO = {
${goPart.aliasLiteral}
};

const ALIASES_ZEN = {
${zenPart.aliasLiteral}
};

/** gateway/opencode-pricing.js 的离线兜底从这里按计划取查找表。 */
export const OPENCODE_PLAN_RATE_INDEX = { go: RATE_INDEX_GO, zen: RATE_INDEX_ZEN };
export const OPENCODE_PLAN_ALIASES = { go: ALIASES_GO, zen: ALIASES_ZEN };

/** 规范化：去括号限定词（如 "(Off-Peak)"、"（≤ 256K tokens）"）、转小写、只留 a-z0-9。 */
function normalizeModelKey(value) {
  return String(value)
    .replace(/（[^）]*）/g, " ")
    .replace(/\\([^)]*\\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function lookup(rateIndex, aliases, modelIdOrName) {
  if (typeof modelIdOrName !== "string") return null;
  const key = normalizeModelKey(modelIdOrName);
  if (!key) return null;
  const rate = rateIndex[key] ?? rateIndex[aliases[key]];
  return rate ? { ...rate } : null;
}

/**
 * 按目录 id 或人类显示名查 OpenCode **Go** 计划的倍率。
 * @returns {{ rateMultiplier: number, monthlyLimitUsd: number|null, valueMultiple: number|null, blendedPerMTok: number } | null}
 */
export function opencodeRateFor(modelIdOrName) {
  return lookup(RATE_INDEX_GO, ALIASES_GO, modelIdOrName);
}

/**
 * 按目录 id 或人类显示名查 OpenCode **Zen**（按量付费）的倍率。
 * @returns {{ rateMultiplier: number, monthlyLimitUsd: number|null, valueMultiple: number|null, blendedPerMTok: number } | null}
 */
export function opencodeZenRateFor(modelIdOrName) {
  return lookup(RATE_INDEX_ZEN, ALIASES_ZEN, modelIdOrName);
}
`;
}
