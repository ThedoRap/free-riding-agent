// 单次实测：直接调渠道函数（账号被禁用，编排层选不到它），只发一次聊天
process.env.FREELOAD_GATEWAY_HOME = process.env.FREELOAD_GATEWAY_HOME || "/root/.codebuddy-gateway";

const { readAccounts, keyringKey, openOAuth } = await import("./accounts/store.js");
const { callDoubaoWorkChat, doubaoWorkModels } = await import("./gateway/doubao-work.js");

const modelId = process.argv[2] || "deepseek-v4-flash";
const acc = (await readAccounts()).find((a) => a.provider === "doubao-work");
const cookie = openOAuth(keyringKey(), acc.oauth)?.accessToken || "";
// 账号 meta 里没有 deviceId/webId；渠道内部会用 /chat 页的真实 web_id 兜底
console.log(`账号 ${acc.id} enabled=${acc.enabled}  metaKeys=${JSON.stringify(Object.keys(acc.meta || {}))}`);

// ② 模型目录（只读）
try {
  const models = await doubaoWorkModels(cookie, acc.meta || {}, { force: true });
  console.log(`\n[模型目录] ${models.length} 个`);
  for (const m of models.slice(0, 14)) console.log(`   ${m.id}  ${m.desc || ""}`);
} catch (err) { console.log(`\n[模型目录] 失败：${err?.message || err}`); }

// ① 聊天（单发）
const body = { model: modelId, messages: [{ role: "user", content: "只回复两个字：收到" }], stream: false };
console.log(`\n[聊天] model=${modelId}，发一次…`);
const t0 = Date.now();
try {
  const res = await callDoubaoWorkChat({ cookie, bodyBuffer: Buffer.from(JSON.stringify(body)), modelId, meta: acc.meta || {} });
  const text = await res.text();
  console.log(`  HTTP ${res.status}  ${Date.now() - t0}ms  x-doubao-code=${res.headers.get("x-doubao-code") || "-"}  x-refused=${res.headers.get("x-refused") || "-"}`);
  console.log(`  响应（前 700 字）：${text.slice(0, 700)}`);
} catch (err) { console.log(`  抛错：${err?.message || err}`); }
process.exit(0);
