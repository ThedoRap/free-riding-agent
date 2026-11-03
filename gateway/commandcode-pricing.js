/**
 * Command Code 模型定价 / 倍率（抓取 commandcode.ai/models 定价表）。
 *
 * 倍率定义（沿用仓库既有约定，同 gateway/opencode-pricing.js 口径）：
 *   · blendedPerMTok = Input + Output（每 1M tokens，1:1 等权；Cache 不计入）；
 *   · 页面把 Input/Output 标为 Free 的模型 → rateMultiplier: 0；
 *   · reference = 全部付费模型 blendedPerMTok 的最小值（最便宜一档）；
 *   · rateMultiplier = blendedPerMTok / reference（最便宜付费模型恰为 1）。
 * Command Code 计费本身就是美元口径（额度 = $），没有逐模型的月限额轴，
 * 所以不存在 OpenCode 的 planCostRatio 分层——单一 costMultiplier 轴即真实消耗速度。
 */

import { COMMANDCODE_RATE_ROWS } from "../models/commandcode-rates.js";
import { directFetch } from "../net/direct-fetch.js";

const MODELS_PAGE_URL = "https://commandcode.ai/models";
const RATES_TTL_MS = 30 * 60_000;
let ratesCache = { byKey: null, fetchedAt: 0, source: "bundled" };

/** 规范化比较键：小写、去全部非字母数字（"Qwen/Qwen3.6-Max-Preview" 与 "qwen-3-6-max-preview" 同键）。 */
export function normalizeModelKey(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 显示名 → 匹配基名：去掉 (latest)/(exp) 等页面上的人口后缀与 -50% 特价徽章再规范化。 */
export function modelBaseKey(value) {
  const base = String(value || "")
    .replace(/\s*\((?:latest|exp|experimental|fast|off-peak|peak)\)\s*/gi, " ")
    .replace(/\s*-\s*\d+(?:\.\d+)?%\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalizeModelKey(base);
}

function round(value, digits) {
  return Math.round(value * 10 ** digits) / 10 ** digits;
}

function cellTexts(rowHtml) {
  return [...rowHtml.matchAll(/<td[\s\S]*?<\/td>/g)]
    .map((m) =>
      m[0]
        .replace(/<[^>]+>/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ")
        .trim()
    );
}

/**
 * 解析模型定价表（/models 页或计划文档页，同一套 table-row 结构）。
 * 每行单元格语义：[名称(+描述), 上下文, 评分, Input, Output, Cache read, Cache write, …]。
 * 价格单元格文本必须是纯 `$x.xx` / `Free`（名称单元格里的 Off-Peak 描述混着 $，
 * 但整格文本不是纯价格形态，天然排除）。
 * 返回 [{ slug, name, free, input, output, cachedRead, cachedWrite }]。
 */
export function parseCommandCodePricingHtml(html) {
  const rows = [];
  for (const m of String(html || "").matchAll(/<tr[^>]*data-slot="table-row"[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = cellTexts(m[1]);
    if (cells.length < 4) continue;
    const slug = m[1].match(/href="\/models\/([a-z0-9-]+)"/i)?.[1] || null;
    const name = cells[0].split("\n")[0].trim() || slug;
    if (!name) continue;
    // 价格单元格：跳过名称/上下文/评分三格后，取连续的纯价格格。
    // · 单元格里可能带「+1」分档徽章（可带空格："$0.66 + 1"）——取价格 token；
    // · 特价行（-50%）一格里有「划线原价 $0.60 + 新价 $0.30」两个 $ 值——取**最后一个**
    //   （生效价）；名称单元格的 Off-Peak 描述是长句，不会命中提取规则。
    const priceCells = cells
      .slice(1)
      .map((c) => {
        const trimmed = c.trim();
        if (/^free$/i.test(trimmed)) return "Free";
        const prices = [...trimmed.matchAll(/\$\s*[\d.,]+/g)].map((m) => m[0].replace(/\s+/g, ""));
        if (prices.length === 0) return null;
        if (/^(\$\s*[\d.,]+|\+\s*1|\s)+$/.test(trimmed)) return prices[prices.length - 1];
        return null;
      })
      .filter(Boolean);
    if (priceCells.length < 2) continue;
    const parse = (token) => {
      if (/^free$/i.test(token)) return 0;
      return Number(String(token).replace(/[$,]/g, ""));
    };
    const input = parse(priceCells[0]);
    const output = parse(priceCells[1]);
    const cachedRead = priceCells[2] != null && !/^free$/i.test(priceCells[2]) ? parse(priceCells[2]) : priceCells[2] != null ? 0 : null;
    const cachedWrite = priceCells[3] != null && !/^free$/i.test(priceCells[3]) ? parse(priceCells[3]) : priceCells[3] != null ? 0 : null;
    rows.push({
      slug,
      name,
      free: input === 0 && output === 0,
      input: Number.isFinite(input) ? input : null,
      output: Number.isFinite(output) ? output : null,
      cachedRead,
      cachedWrite,
    });
  }
  return rows;
}

/** 由原始行计算 blended 与倍率（合并多来源后调用）。 */
export function computeCommandCodeRates(rows) {
  if (rows.length === 0) throw new Error("定价表解析为空，页面布局可能变了。");
  // 同一 slug/名称的多行（分档价）取 blended 最低档
  const bySlug = new Map();
  for (const row of rows) {
    const key = row.slug || normalizeModelKey(row.name);
    const existing = bySlug.get(key);
    const blended = row.free ? 0 : round((row.input ?? 0) + (row.output ?? 0), 6);
    if (!existing || blended < existing.blendedPerMTok) {
      bySlug.set(key, { ...row, blendedPerMTok: blended });
    }
  }
  const paid = [...bySlug.values()].filter((r) => !r.free && r.blendedPerMTok > 0);
  if (paid.length === 0) throw new Error("定价表里没有任何付费模型行，无法计算 reference。");
  const reference = Math.min(...paid.map((r) => r.blendedPerMTok));
  const out = [];
  for (const row of bySlug.values()) {
    out.push({
      slug: row.slug,
      name: row.name,
      free: row.free,
      input: row.input,
      output: row.output,
      cachedRead: row.cachedRead,
      cachedWrite: row.cachedWrite,
      blendedPerMTok: row.free ? 0 : row.blendedPerMTok,
      costMultiplier: row.free ? 0 : round(row.blendedPerMTok / reference, 3),
      rateMultiplier: row.free ? 0 : round(row.blendedPerMTok / reference, 3),
    });
  }
  return out;
}

async function fetchPricingRows() {
  // 走 directFetch 而非裸 fetch：出站通道封闭性（硬约束 9）。抓不到只影响
  // 倍率刷新，调用方会回落到内置 COMMANDCODE_RATE_ROWS，不阻断聊天。
  const res = await directFetch(MODELS_PAGE_URL, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Command Code 定价页 HTTP ${res.status}`);
  const html = await res.text();
  const rows = parseCommandCodePricingHtml(html);
  if (rows.length < 10) throw new Error(`Command Code 定价表只解析出 ${rows.length} 行，布局可能变了。`);
  return rows;
}

/**
 * 实时抓取 /models 定价表并计算倍率（30 分钟进程内缓存）。
 * 失败 throw —— 兜底由调用方决定（resolveCommandCodeRate 已回落内置表）。
 * 返回 { rows, byKey: Map<normalizedKey, row>, source: "live" }；键覆盖 slug 与显示名。
 */
export async function fetchCommandCodeRates() {
  if (ratesCache.byKey && Date.now() - ratesCache.fetchedAt < RATES_TTL_MS) {
    return { rows: ratesCache.rows, byKey: ratesCache.byKey, source: ratesCache.source };
  }
  const rows = computeCommandCodeRates(await fetchPricingRows());
  const byKey = new Map();
  for (const row of rows) {
    for (const key of [row.slug, row.name, modelBaseKey(row.name)].map(normalizeModelKey)) {
      if (key && !byKey.has(key)) byKey.set(key, row);
    }
  }
  ratesCache = { rows, byKey, fetchedAt: Date.now(), source: "live" };
  return { rows, byKey, source: "live" };
}

/** 内置表的键映射（slug + 显示名 + 基名 + 目录 id 显式别名）。 */
function bundledByKey() {
  const byKey = new Map();
  for (const row of COMMANDCODE_RATE_ROWS) {
    for (const key of [row.slug, row.name, modelBaseKey(row.name), ...(row.ids || [])].map(normalizeModelKey)) {
      if (key && !byKey.has(key)) byKey.set(key, row);
    }
  }
  return byKey;
}

/**
 * 按目录 id 或显示名查倍率（实时表优先，内置表兜底）。
 * 返回 { rateMultiplier, costMultiplier, blendedPerMTok, tokenPrices, free, source } | null。
 * 查不到就返回 null（绝不猜）。
 */
export async function resolveCommandCodeRate(idOrName) {
  const key = normalizeModelKey(idOrName);
  if (!key) return null;
  let byKey = null;
  let source = "bundled";
  try {
    ({ byKey, source } = await fetchCommandCodeRates());
  } catch {
    byKey = bundledByKey();
  }
  const row = byKey.get(key) || null;
  if (!row) return null;
  return {
    rateMultiplier: row.rateMultiplier,
    costMultiplier: row.costMultiplier,
    blendedPerMTok: row.blendedPerMTok,
    free: row.free,
    tokenPrices: {
      input: row.input ?? null,
      output: row.output ?? null,
      cachedRead: row.cachedRead ?? null,
      cachedWrite: row.cachedWrite ?? null,
    },
    source,
  };
}
