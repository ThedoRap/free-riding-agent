import { directFetch } from "../net/direct-fetch.js";

/**
 * OpenDesign 倍率（2026-11-07，用户确认口径）。
 *
 * 数据源：
 *   · 套餐表 https://open-design.ai/zh/model-credits/ ：Go $10/月、总额度 $220；Plus $20/$310；Pro $100/$480；Max $200/$900
 *   · 每模型套餐额度 https://open-design.ai/zh/pricing/ ：.dpu-row 里
 *     <span data-usage-value="go">$120</span> 这组数字是「该模型在套餐里分到的美元额度」
 *
 * ── rateMultiplier 口径 ─────────────────────────────────────────
 * **每个模型各自算**：月费 ÷ 该模型的套餐额度。用户举例（Go $10/月）：
 *   DeepSeek V4.1 Flash Eco → 10 / 220 ≈ 0.0455
 *   DeepSeek V4.1 Flash     → 10 / 120 ≈ 0.0833
 * 越小越便宜，与仓库约定一致。
 *
 * 页面上的 0.27× / 1× / 4× 是 Design Plan 额度扣除倍率（同一模型扣额度快慢），
 * **不参与**本字段计算——早期版本错把两者相乘，已纠正。
 *
 * 套餐口径：默认 Go（最普及档）；换套餐改 DEFAULT_PLAN。
 */

export const OPENDESIGN_PLANS_URL = "https://open-design.ai/zh/model-credits/";
export const OPENDESIGN_PRICING_URL = "https://open-design.ai/zh/pricing/";
export const OPENDESIGN_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

const CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_PLAN = "go";

/** 套餐 → 月费与每月总额度（抓取失败时的兜底）。 */
export const OPENDESIGN_PLANS = {
  go: { label: "Go", monthlyUsd: 10, totalUsd: 220 },
  plus: { label: "Go Plus", monthlyUsd: 20, totalUsd: 310 },
  pro: { label: "Go Pro", monthlyUsd: 100, totalUsd: 480 },
  max: { label: "Go Max", monthlyUsd: 200, totalUsd: 900 },
};

/**
 * 每个模型在各套餐下分到的美元额度（2026-11-07 实测 pricing 页）。
 * 抓取失败时用这张表算倍率，**必须覆盖全部 14 个模型**，否则断网刷新会让
 * 大部分模型退回「倍率未公布」（审计第 9 轮 #1）。
 */
export const OPENDESIGN_MODEL_ALLOWANCES = {
  "DeepSeek V4.1 Flash": { go: 120, plus: 160, pro: 360, max: 600 },
  "DeepSeek V4.1 Flash Eco": { go: 220, plus: 290 },
  "MiniMax M3.1 Flash": { go: 60, plus: 80, pro: 180, max: 300 },
  "MiMo V2.6 Flash": { go: 60, plus: 80, pro: 180, max: 300 },
  "MiMo V2.6 Pro": { go: 60, plus: 80, pro: 180, max: 300 },
  "Hy4 Preview": { go: 60, plus: 80, pro: 180, max: 300 },
  "DeepSeek V4 Flash": { go: 60, plus: 80, pro: 180, max: 300 },
  "DeepSeek V4 Flash Vision Exp": { go: 60, plus: 80, pro: 180, max: 300 },
  "DeepSeek V4 Pro": { go: 60, plus: 80, pro: 180, max: 300 },
  "GLM-5.3 Flash": { go: 60, plus: 80, pro: 180, max: 300 },
  "Kimi K2.7 Code": { go: 60, plus: 80, pro: 180, max: 300 },
  "Claude Haiku 5.5": { go: 30, plus: 40, pro: 90, max: 150 },
  "GLM-5.3 Flash-X": { go: 30, plus: 40, pro: 90, max: 150 },
  "GPT-6 Luna": { go: 15, plus: 20, pro: 45, max: 75 },
};

/** 模型展示名 → 上游模型 id。 */
const NAME_TO_ID = {
  "deepseek v4.1 flash": "deepseek-v4.1-flash",
  "deepseek v4.1 flash eco": "deepseek-v4.1-flash-eco",
  "minimax m3.1 flash": "minimax-m3.1-flash",
  "mimo v2.6 flash": "mimo-v2.6-flash",
  "mimo v2.6 pro": "mimo-v2.6-pro",
  "hy4 preview": "hy4-preview",
  "deepseek v4 flash": "deepseek-v4-flash",
  "deepseek v4 flash vision exp": "deepseek-v4-flash-vision-exp",
  "deepseek v4 pro": "deepseek-v4-pro",
  "glm-5.3 flash": "glm-5.3-flash",
  "glm-5.3 flash-x": "glm-5.3-flashx",
  "kimi k2.7 code": "kimi-k2.7-code",
  "claude haiku 5.5": "claude-haiku-5.5",
  "gpt-6 luna": "gpt-6-luna",
};

function normalizeName(value) {
  return String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function toNumber(value) {
  const n = Number(String(value || "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** 解析套餐表（model-credits 页）：Go/Plus/Pro/Max 的月费与每月总额度。 */
export function parsePlanTableHtml(html) {
  const plans = {};
  const rowRe = /<tr[^>]*>\s*<t[hd][^>]*>\s*(Go|Plus|Pro|Max)\s*<\/t[hd]>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRe.exec(html))) {
    const key = m[1].toLowerCase();
    const cells = [...m[2].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) =>
      c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim());
    // 列序：月费 | 每月最高总额度 | 套餐模型额度 | （运算符） | Design Plan | 7 天 | 5 小时
    const monthlyUsd = toNumber(cells[0]);
    const totalUsd = toNumber(cells[1]);
    if (!monthlyUsd || !totalUsd) continue;
    const proper = key === "plus" ? "Go Plus" : key === "pro" ? "Go Pro" : key === "max" ? "Go Max" : "Go";
    plans[key] = { label: proper, monthlyUsd, totalUsd };
  }
  return plans;
}

/**
 * 解析「每个模型的套餐额度」（pricing 页 .dpu-row）。
 *
 * 每行有两组 data-usage-value：前一组是额度点数（266,933），后一组是美元额度（$220）。
 * 只取带 $ 的那组；同套餐多次出现时以最后一次为准（第二组覆盖第一组）。
 * 返回 { 模型名: { go: 220, plus: 290 } }。
 */
export function parseModelAllowancesHtml(html) {
  const out = {};
  // dpu-row 是 div，内部还有 div，用「下一行开头」做边界最稳；
  // class 可能是 "dpu-row dpu-head" 这类多类名，不能精确匹配。
  const chunks = html.split(/<div[^>]*class="dpu-row[^"]*"/i).slice(1);
  for (const chunk of chunks) {
    const row = chunk.split(/<div[^>]*class="dpu-row[^"]*"/i)[0];
    const nameMatch = row.match(/<strong[^>]*>([\s\S]*?)<\/strong>/i);
    if (!nameMatch) continue;
    const name = nameMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!name) continue;
    const usd = {};
    // 属性后面还可能跟 data-astro-cid-*，不能要求紧跟 '>'
    for (const v of row.matchAll(/data-usage-value="([a-z]+)"[^>]*>\s*([^<]*)</gi)) {
      const text = v[2].trim();
      if (!text.startsWith("$")) continue; // 点数那组没有 $
      const n = toNumber(text);
      if (n !== null) usd[v[1].toLowerCase()] = n;
    }
    if (Object.keys(usd).length) out[name] = usd;
  }
  return out;
}

/** rateMultiplier = 套餐月费 ÷ 该模型在该套餐下的额度。 */
export function computeRateMultiplier(allowanceUsd, planKey = DEFAULT_PLAN, plans = OPENDESIGN_PLANS) {
  const plan = plans[planKey] || OPENDESIGN_PLANS[planKey] || OPENDESIGN_PLANS[DEFAULT_PLAN];
  const allowance = Number(allowanceUsd);
  if (!plan?.monthlyUsd || !Number.isFinite(allowance) || allowance <= 0) return null;
  return Math.round((plan.monthlyUsd / allowance) * 10000) / 10000;
}

/** 模型名或 id → rateMultiplier（默认 Go 套餐口径）。 */
export function rateForModel(nameOrId, { planKey = DEFAULT_PLAN, plans = OPENDESIGN_PLANS, allowances = OPENDESIGN_MODEL_ALLOWANCES } = {}) {
  const key = normalizeName(nameOrId);
  const id = NAME_TO_ID[key] || key;
  const displayName = Object.keys(NAME_TO_ID).find((n) => NAME_TO_ID[n] === id) || key;
  // allowance 表的键是展示名（大小写不定），做一次不区分大小写匹配
  const matchKey = Object.keys(allowances).find((k) => normalizeName(k) === normalizeName(displayName))
    || Object.keys(allowances).find((k) => normalizeName(k) === key);
  if (!matchKey) return null;
  const row = allowances[matchKey] || {};
  // 只有部分套餐公布额度的模型（如 Eco 只有 go/plus）：该套餐缺额度时回落 go，
  // 而不是静默返回 null 让刷新后丢倍率（审计第 9 轮 #4）。
  const usd = row[planKey] ?? row[DEFAULT_PLAN];
  return computeRateMultiplier(usd, planKey in row ? planKey : DEFAULT_PLAN, plans);
}

/** 模型展示名 → 是否有该套餐额度（供上层决定是否提示）。 */
export function allowanceForModel(nameOrId, { planKey = DEFAULT_PLAN, allowances = OPENDESIGN_MODEL_ALLOWANCES } = {}) {
  const key = normalizeName(nameOrId);
  const matchKey = Object.keys(allowances).find((k) => normalizeName(k) === key);
  if (!matchKey) return null;
  return allowances[matchKey]?.[planKey] ?? null;
}

let cache = { at: 0, plans: OPENDESIGN_PLANS, allowances: OPENDESIGN_MODEL_ALLOWANCES, source: "bundled", error: null, ttl: CACHE_TTL_MS };
const FAILURE_TTL_MS = 5 * 60 * 1000;

/**
 * 抓取定价页 + 套餐页，解析套餐与每模型额度。失败回落内置表并如实返回 source/error。
 * 成功缓存 30 分钟；**失败只缓存 5 分钟**，避免一次瞬时网络错误把「兜底表」
 * 钉住半小时、拖慢恢复（审计第 9 轮 #2）。面板「刷新」传 force 绕过。
 */
export async function fetchOpenDesignRates({ force = false, fetchFn = directFetch } = {}) {
  if (!force && cache.at && Date.now() - cache.at < (cache.ttl || CACHE_TTL_MS)) return cache;
  try {
    const headers = { "User-Agent": OPENDESIGN_USER_AGENT, Accept: "text/html" };
    const [pricingRes, plansRes] = await Promise.all([
      fetchFn(OPENDESIGN_PRICING_URL, { headers, signal: AbortSignal.timeout(20_000) }),
      fetchFn(OPENDESIGN_PLANS_URL, { headers, signal: AbortSignal.timeout(20_000) }),
    ]);
    if (!pricingRes.ok) throw new Error(`定价页 HTTP ${pricingRes.status}`);
    const pricingHtml = await pricingRes.text();
    const plansHtml = plansRes.ok ? await plansRes.text() : "";
    const allowances = parseModelAllowancesHtml(pricingHtml);
    const plans = plansHtml ? parsePlanTableHtml(plansHtml) : {};
    const parsedOk = Object.keys(allowances).length > 0;
    cache = {
      at: Date.now(),
      plans: Object.keys(plans).length ? plans : OPENDESIGN_PLANS,
      allowances: parsedOk ? allowances : OPENDESIGN_MODEL_ALLOWANCES,
      // 解析为空说明拿到的是兜底表，source 如实标 bundled（别让上层以为用了页面数据）
      source: parsedOk ? "page" : "bundled",
      error: parsedOk ? null : "定价页未解析到模型额度表",
      ttl: parsedOk ? CACHE_TTL_MS : FAILURE_TTL_MS,
    };
  } catch (err) {
    cache = {
      at: Date.now(),
      plans: OPENDESIGN_PLANS,
      allowances: OPENDESIGN_MODEL_ALLOWANCES,
      source: "bundled",
      error: err?.message || "定价页抓取失败",
      ttl: FAILURE_TTL_MS,
    };
  }
  return cache;
}

/**
 * 供模型刷新使用：id → rateMultiplier 映射。
 * 抓取失败的模型回落内置 catalog 的静态倍率，保证「刷新后倍率不会丢」（审计 #1）。
 */
export async function openDesignRateMap({ force = false, fetchFn, planKey = DEFAULT_PLAN } = {}) {
  const rates = await fetchOpenDesignRates({ force, fetchFn });
  const { opendesignModels } = await import("../models/catalog/opendesign.js");
  const staticRates = Object.fromEntries(opendesignModels.map((m) => [m.id, m.rateMultiplier]));
  const map = {};
  for (const id of new Set(Object.values(NAME_TO_ID))) {
    const value = rateForModel(id, { planKey, plans: rates.plans, allowances: rates.allowances });
    if (value !== null) map[id] = value;
    else if (staticRates[id] !== undefined) map[id] = staticRates[id];
  }
  return { map, source: rates.source, error: rates.error };
}
