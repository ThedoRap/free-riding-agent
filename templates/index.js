import {
  CORE_SOURCE,
  CF_ENTRY_SOURCE,
  VERCEL_ENTRY_SOURCE,
  denoEntrySource,
} from "./relay-worker-core.js";

/** Cloudflare Worker（ES module）源码 */
export function cloudflareWorkerSource() {
  return `${CORE_SOURCE}\n${CF_ENTRY_SOURCE}`;
}

/** Vercel Edge Function 源码（api/relay.js） */
export function vercelEdgeSource() {
  return `${CORE_SOURCE}\n${VERCEL_ENTRY_SOURCE}`;
}

/** Deno Deploy main.ts 源码（RELAY_TOKEN 生成期嵌入，复核修订 §4.2 注） */
export function denoMainSource(relayToken) {
  return `${CORE_SOURCE}\n${denoEntrySource(relayToken)}`;
}

/** vercel.json（与参考 vercel-deploy/route.js:88-92 一致） */
export function vercelJsonSource() {
  return JSON.stringify({ rewrites: [{ source: "/(.*)", destination: "/api/relay" }] });
}
