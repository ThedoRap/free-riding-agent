/**
 * capy —— 模型表（Capy 广告赞助免费模型）。
 *
 * ── 这是**种子表**，只有一条
 *   权威清单在 `GET /app/models?orgId=`，刷新时由 `gateway/capy.js::capyModels()`
 *   过滤 `isFirstPartyModel` 后整表替换。参考实现的 README 只给了一个实测 id
 *   （`deepseek/deepseek-v4.1-flash-ads`），并说明「模型名不认识也没关系，
 *   网关会自动回退到可用的 ads 模型」。
 *
 * ── 为什么不把参考实现里见过的其它 id 也塞进来
 *   Capy 的免费模型集合**随账号与时间变**（`ads` / `unavailable` /
 *   `route.locked` 都是上游动态判的）。种子表多写一条，就多一个「页面上列着、
 *   调了却扣额度或 4xx」的风险。宁可首屏只有一条，刷新后拿真表。
 *
 * ── 倍率
 *   广告赞助模型 pricing 三项全 0（这正是 FirstParty 的判据），所以不写 rate ——
 *   写 0 会被「未公布倍率」的排序规则当成已公布。额度页按「广告赞助 · 不耗额度」展示。
 */
export const capyCatalogModels = [
  { id: "deepseek/deepseek-v4.1-flash-ads", name: "DeepSeek V4.1 Flash（广告赞助）" },
];
