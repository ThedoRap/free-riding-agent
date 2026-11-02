/**
 * 抓取 Command Code /models 定价页，计算每个模型的倍率并重新生成 models/commandcode-rates.js。
 * 运行：node scripts/scrape-commandcode-rates.mjs
 *
 * 解析/计算逻辑在 gateway/commandcode-pricing.js（运行时刷新共用同一实现）；
 * 本文件生成的静态表是**离线兜底**。目录 id 别名取 models/catalog/commandcode.js
 * 的内置清单（按显示名规范化命中），让按 id 的查找也能离线命中。
 */
import { writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseCommandCodePricingHtml, computeCommandCodeRates, normalizeModelKey, modelBaseKey } from "../gateway/commandcode-pricing.js";
import { commandcodeModels } from "../models/catalog/commandcode.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const res = await fetch("https://commandcode.ai/models", { signal: AbortSignal.timeout(30_000) });
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const html = await res.text();
const raw = parseCommandCodePricingHtml(html);
const rows = computeCommandCodeRates(raw);
console.log(`解析 ${raw.length} 行定价，合并后 ${rows.length} 个模型`);

// 目录 id 别名：内置目录显示名规范化 → 命中定价行（slug 名与目录名可能有
// "(latest)" 等后缀差异，规范化后通常一致；仍查不到的如实跳过，不猜）。
const byName = new Map(rows.map((r) => [modelBaseKey(r.name), r]));
const bySlug = new Map(rows.map((r) => [normalizeModelKey(r.slug || ""), r]));
const aliasMap = {};
let matched = 0;
for (const entry of commandcodeModels) {
  const row =
    byName.get(modelBaseKey(entry.name)) ||
    bySlug.get(normalizeModelKey(entry.id.split("/").pop() || "")) ||
    bySlug.get(normalizeModelKey(entry.id));
  if (row) {
    matched++;
    row.ids = [...new Set([...(row.ids || []), entry.id])];
    aliasMap[entry.id] = row.name;
  } else {
    console.log(`  目录模型未命中定价行：${entry.id}（${entry.name}）`);
  }
}
console.log(`目录命中 ${matched}/${commandcodeModels.length}`);

const header = `/**
 * 本文件由 scripts/scrape-commandcode-rates.mjs 自动生成 —— **不要手改**。
 * 数据源：https://commandcode.ai/models 定价表（解析/计算逻辑在
 * gateway/commandcode-pricing.js，与运行时实时抓取共用同一实现）。
 * 重新生成：node scripts/scrape-commandcode-rates.mjs
 * 运行时刷新优先实时抓取同一页面；本文件是**离线兜底**，不是唯一数据源。
 *
 * 倍率定义（沿用仓库既有约定：rateMultiplier: 0 = 免费，数值越大越贵）：
 *  1. blendedPerMTok = Input + Output（每 1M tokens，1:1 等权；Cache 不计入）；
 *  2. 页面把 Input/Output 标为 Free 的模型 → rateMultiplier: 0；
 *  3. reference = 全部付费模型 blendedPerMTok 的最小值；
 *  4. rateMultiplier = blendedPerMTok / reference（最便宜付费模型恰为 1）。
 * ids 是 models/catalog/commandcode.js 内置目录中命中该定价行的模型 id
 * （生成时按显示名规范化匹配），供离线按 id 查找。
 */

`;

const body =
  "/** 页面定价行原样数据（合并去重后；分档价取 blended 最低档）。 */\n" +
  "export const COMMANDCODE_RATE_ROWS = [\n" +
  rows
    .map((r) =>
      "  " +
      JSON.stringify({
        slug: r.slug,
        name: r.name,
        free: r.free,
        input: r.input,
        output: r.output,
        cachedRead: r.cachedRead,
        cachedWrite: r.cachedWrite,
        blendedPerMTok: r.blendedPerMTok,
        costMultiplier: r.costMultiplier,
        rateMultiplier: r.rateMultiplier,
        ...(r.ids?.length ? { ids: r.ids } : {}),
      }) +
      ","
    )
    .join("\n") +
  "\n];\n\n" +
  `/** 规范化：转小写、只留 a-z0-9（slug / 显示名 / 目录 id 共用同一键空间）。 */
function normalizeModelKey(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 查找表：slug / 显示名（含基名）/ 目录 id 显式别名 → 倍率数据（离线兜底）。 */
const RATE_INDEX = (() => {
  const index = {};
  for (const row of COMMANDCODE_RATE_ROWS) {
    const value = {
      blendedPerMTok: row.blendedPerMTok,
      costMultiplier: row.costMultiplier,
      rateMultiplier: row.rateMultiplier,
      free: row.free,
      tokenPrices: {
        input: row.input,
        output: row.output,
        cachedRead: row.cachedRead,
        cachedWrite: row.cachedWrite,
      },
    };
    for (const key of [row.slug, row.name, ...(row.ids || [])]) {
      const k = normalizeModelKey(key);
      if (k && index[k] === undefined) index[k] = value;
    }
  }
  return index;
})();

/**
 * 按目录 id / 显示名 / slug 查 Command Code 的倍率（离线兜底口径）。
 * @returns {{ rateMultiplier: number, costMultiplier: number, blendedPerMTok: number, free: boolean, tokenPrices: object } | null}
 */
export function commandcodeRateFor(modelIdOrName) {
  const key = normalizeModelKey(modelIdOrName);
  if (!key) return null;
  const rate = RATE_INDEX[key];
  return rate ? { ...rate, tokenPrices: { ...rate.tokenPrices } } : null;
}
`;

const outPath = join(root, "models", "commandcode-rates.js");
writeFileSync(outPath, header + body, "utf8");
console.log(`已写入 ${outPath}`);
