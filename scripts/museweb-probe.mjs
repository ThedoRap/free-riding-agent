#!/usr/bin/env node
/**
 * MuseWeb 现场探测：Cookie → 会话 → Noise 凭据 → 握手 → 试调对话。
 *
 * 用法（在服务器上）：
 *   node scripts/museweb-probe.mjs '<cookie>'
 *   node scripts/museweb-probe.mjs '<cookie>' --socks socks5://127.0.0.1:21002
 *   node scripts/museweb-probe.mjs '<cookie>' --vm <vm-id>
 *
 * 报错分类（每一类都指向确定的下一步）：
 *   cookie_invalid      Cookie 过期/不完整 → 重新从浏览器复制
 *   no_vm               会话里没有 VM → 先在网页端开一台
 *   token_denied        /api/hatch/token 拒绝 → Cookie 有会话但无 hatch 权限
 *   upgrade_401         WS 升级被拒 → notary/auth 令牌不被接受
 *   handshake_fail      Noise 握手失败 → 协议或内核版本不匹配
 *   route_unavailable   通道能通但对话路由 404 → 需按实际路由表校正
 */

import { directFetch } from "../net/direct-fetch.js";
import {
  fetchMuseWebSession,
  fetchMuseWebNoiseToken,
  fetchMuseWebNotaryToken,
  pickMuseWebVm,
  provisionMuseWebCredentials,
} from "../gateway/museweb.js";
import { connectMuseNoise, request } from "../net/muse-noise-client.js";

const args = process.argv.slice(2);
const cookie = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
const socksIdx = args.indexOf("--socks");
const socks = socksIdx >= 0 ? args[socksIdx + 1] : null;
const vmIdx = args.indexOf("--vm");
const forcedVm = vmIdx >= 0 ? args[vmIdx + 1] : "";

if (!cookie) {
  console.error("用法：node scripts/museweb-probe.mjs '<cookie>' [--socks socks5://...] [--vm <id>]");
  process.exit(2);
}

const step = (n, msg) => console.log(`\n[${n}] ${msg}`);
const ok = (msg) => console.log(`    ✅ ${msg}`);
const bad = (code, err) => {
  console.log(`    ❌ [${code}] ${err?.message || err}`);
  process.exit(1);
};

// ── ① Cookie → 会话 ───────────────────────────────────────────
step(1, "GET /api/session");
let session;
try {
  session = await fetchMuseWebSession(cookie, { fetchFn: directFetch });
  ok(`会话可用，顶层键：${Object.keys(session || {}).slice(0, 12).join(", ") || "(空)"}`);
} catch (err) {
  if (err?.status === 401 || err?.status === 403) bad("cookie_invalid", err);
  bad("session_failed", err);
}

// ── ② 找 VM ──────────────────────────────────────────────────
step(2, "从会话里解析 vm_id");
let vmId = forcedVm;
if (!vmId) {
  const vm = pickMuseWebVm(session);
  if (!vm) {
    console.log("    会话里没找到 uuid 形态的 vm_id。原始响应：");
    console.log("    " + JSON.stringify(session).slice(0, 1200));
    bad("no_vm", "需要先在 muse.ai 网页端创建/启动一台 VM");
  }
  vmId = vm.vmId;
}
ok(`vm_id = ${vmId}`);

// ── ③ 换 Noise 凭据 ──────────────────────────────────────────
step(3, "POST /api/hatch/token");
let tokenInfo;
try {
  tokenInfo = await fetchMuseWebNoiseToken(cookie, vmId, { fetchFn: directFetch });
  ok(`token 长度 ${tokenInfo.token.length}，notary_token ${tokenInfo.notaryToken ? "已返回" : "未返回"}`);
} catch (err) {
  if (err?.status === 401 || err?.status === 403) bad("token_denied", err);
  bad("token_failed", err);
}

step(4, "POST /api/hatch/noise-notary-token（兜底）");
let notaryToken = tokenInfo.notaryToken;
if (!notaryToken) {
  try {
    notaryToken = await fetchMuseWebNotaryToken(cookie, vmId, { fetchFn: directFetch });
    ok("notary token 已单独取到");
  } catch (err) {
    console.log(`    ⚠️  未取到（继续试）：${err.message}`);
  }
} else {
  ok("已从 token 接口拿到，跳过");
}

// ── ⑤ Noise 握手 ─────────────────────────────────────────────
step(5, "wss://hatch.metaaivm.com/v1/noise → Noise_XX 握手");
let conn;
try {
  conn = await connectMuseNoise({ vmId, cookie, notaryToken, socks, timeoutMs: 25000 });
  ok(`握手完成，handshakeHash=${Buffer.from(conn.handshakeHash).toString("hex").slice(0, 32)}…`);
} catch (err) {
  const msg = String(err?.message || err);
  if (msg.includes("401")) bad("upgrade_401", err);
  bad("handshake_fail", err);
}

// ── ⑥ 试调对话路由（探测候选路径）─────────────────────────────
step(6, "通道内探测对话路由");
const candidates = [
  { service: "daemon", method: "POST", path: "/v1/chat" },
  { service: "daemon", method: "POST", path: "/v1/completions" },
  { service: "daemon", method: "POST", path: "/api/chat" },
  { service: "daemon", method: "GET", path: "/v1/models" },
  { service: "daemon", method: "GET", path: "/health" },
];
for (const route of candidates) {
  const label = `${route.method} ${route.path}`;
  try {
    const resp = await request(conn, {
      service: route.service,
      method: route.method,
      path: route.path,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: route.method === "GET" ? null : Buffer.from(JSON.stringify({ model: "muse-wonder-1.0", messages: [{ role: "user", content: "hi" }] })),
      timeoutMs: 30_000,
    });
    console.log(`    ${label} → ${resp.status}，${resp.body.length} 字节`);
    if (resp.body.length) console.log(`       ${resp.body.toString("utf8").slice(0, 300).replace(/\s+/g, " ")}`);
  } catch (err) {
    console.log(`    ${label} → 失败：${String(err?.message || err).slice(0, 160)}`);
    // 一条失败就重建连接（transport 失败后自身置 dead）
    break;
  }
}

console.log("\n=== 探测结束 ===");
console.log("把上面的输出发我，我按实际响应校正路由与响应解析。");
process.exit(0);
