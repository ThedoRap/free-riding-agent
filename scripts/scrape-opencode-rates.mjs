#!/usr/bin/env node
/**
 * 抓取 OpenCode 两个计划的定价页，计算每个模型的倍率并重新生成 models/opencode-rates.js。
 *
 *   node scripts/scrape-opencode-rates.mjs          # 抓取两个计划并写入生成文件
 *   node scripts/scrape-opencode-rates.mjs --check  # 只验证解析 + 打印摘要，不写文件
 *
 * 本脚本是 gateway/opencode-pricing.js 的薄封装（解析/计算/渲染都在模块里，运行时
 * 刷新走的是同一个实现）：
 *   Go  计划  https://opencode.ai/v2/docs/console/go/     两张或三张 6 列定价表 + Model ID 映射表
 *   Zen 计划  https://opencode.ai/v2/docs/console/models/ 一张 5 列定价表（按量付费）+ Model ID 映射表
 *
 * 倍率定义见 gateway/opencode-pricing.js 头注释（blended = Input + Output 1:1 等权、
 * Free → 0、reference = 付费行最低 blended、分档取最低档、valueMultiple 以 Go 计划价
 * $10 为分母，Zen 无计划价 → null）。
 *
 * 失败策略：**不做离线兜底** —— 任一计划抓取失败、定价表找不到、行数低于下限、
 * 计划价对不上，一律非零退出，绝不静默写出残缺/假数据。
 */
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  OPENCODE_PLANS,
  fetchOpenCodePricingHtml,
  computeOpenCodeRatesFromHtml,
  renderRatesModule,
} from "../gateway/opencode-pricing.js";

const OUT_FILE = fileURLToPath(new URL("../models/opencode-rates.js", import.meta.url));

function fail(message) {
  console.error(`[scrape-opencode-rates] 失败：${message}`);
  process.exit(1);
}

function printSummary(result) {
  const { planDef, rows, matchedCatalogIds, collisions, reference } = result;
  const primaryRows = rows.filter((row) => row.tableName === planDef.primaryTable);
  const pad = (text, width) => String(text).padEnd(width);
  const limitHeader = planDef.hasMonthlyLimit ? pad("limit$", 8) + pad("xPlan", 7) : "";
  console.log(
    `\nOpenCode ${planDef.label} 定价摘要（reference = $${reference}/1M tok，即最便宜付费模型` +
      `${planDef.planPriceUsd != null ? `；计划价 $${planDef.planPriceUsd}/月` : "；按量付费无计划价"}）`
  );
  console.log(`${pad("Model", 38)}${pad("blended", 9)}${pad("rate", 8)}${limitHeader}catalog`);
  console.log("-".repeat(96));
  for (const row of primaryRows) {
    const ids = row.catalogIds.join(", ");
    const limitCells = planDef.hasMonthlyLimit
      ? pad(row.monthlyLimitUsd ?? "∞", 8) + pad(row.valueMultiple ?? "-", 7)
      : "";
    console.log(
      `${pad(row.name, 38)}${pad(row.isFree ? "free" : `$${row.blendedPerMTok}`, 9)}${pad(
        row.rateMultiplier.toFixed(3),
        8
      )}${limitCells}${row.matched ? ids : "— 未匹配（无目录 id）"}`
    );
  }
  console.log("-".repeat(96));
  const unmatched = primaryRows.filter((row) => !row.matched);
  console.log(
    `共 ${primaryRows.length} 行（${planDef.primaryTable} 表）：匹配 ${primaryRows.length - unmatched.length}，未匹配 ${unmatched.length}`
  );
  if (unmatched.length > 0) {
    console.log(
      `未匹配行（页面有定价但没有对应目录 id，不发明 id）：\n  ${unmatched.map((row) => row.name).join("\n  ")}`
    );
  }
  if (collisions.length > 0) {
    console.log(
      `分档价合并（同 id 多档，取最低 blended）：\n  ${collisions
        .map((c) => `${c.dropped} → 保留 ${c.keep}`)
        .join("\n  ")}`
    );
  }
  const matchedIds = [...matchedCatalogIds.keys()];
  console.log(`目录中拿到倍率的 id（${matchedIds.length}）：${matchedIds.join(", ")}`);
}

async function main() {
  const checkOnly = process.argv.includes("--check");
  const planResults = [];
  for (const planId of Object.keys(OPENCODE_PLANS)) {
    let result;
    try {
      const html = await fetchOpenCodePricingHtml(planId);
      result = computeOpenCodeRatesFromHtml(html, { plan: planId });
    } catch (error) {
      fail(`${OPENCODE_PLANS[planId].label} 计划处理失败（不做离线兜底，不写文件）：${error?.message || error}`);
    }
    printSummary(result);
    planResults.push({ plan: planId, computed: result });
  }

  if (checkOnly) {
    console.log("\n--check：两个计划的解析与计算通过，未写文件。");
    return;
  }
  const module_ = renderRatesModule(planResults);
  await writeFile(OUT_FILE, module_, "utf8");
  const counts = planResults
    .map(({ plan, computed }) => {
      const planDef = computed.planDef;
      const primaryCount = computed.rows.filter((row) => row.tableName === planDef.primaryTable).length;
      return `${planDef.label} ${primaryCount} 行`;
    })
    .join("、");
  const indexSizes = planResults
    .map(({ plan, computed }) => `${plan}: ${Object.keys(computed.rateByKey).length}`)
    .join(", ");
  const aliasCounts = planResults
    .map(({ plan, computed }) => `${plan}: ${Object.keys(computed.aliases).length}`)
    .join(", ");
  console.log(`\n已写出 ${OUT_FILE}（${counts}、RATE_INDEX ${indexSizes}、别名 ${aliasCounts}）。`);
}

main().catch((error) => fail(error?.stack || error?.message || String(error)));
