import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 登录流程出网通道作用域（2026-10-27）。
 *
 * 面板「登录出网通道」选择器对所有渠道登录生效的实现机制：
 * API handler 用 runWithLoginFetch(relayFetch, fn) 包住登录流程，流程内所有
 * directFetch 调用（含动态 import 的 gateway 模块、login-poller 的定时回调）
 * 都自动改走中继 —— 无需逐个改各 gateway/*.js 的函数签名。
 *
 * AsyncLocalStorage 会随 async 链路传播：startLoginPolling 在作用域内启动的
 * setInterval 回调同样命中，设备码轮询全程走选中继。
 */

const als = new AsyncLocalStorage();

/** 在指定 fetch 通道内执行 fn；fetchFn 为 null 时保持直连。 */
export function runWithLoginFetch(fetchFn, fn, relayId) {
  return als.run({ fetchFn, relayId }, fn);
}

/** 当前异步链路绑定的登录 fetch 通道；未在作用域内返回 null。 */
export function currentLoginFetch() {
  return als.getStore()?.fetchFn || null;
}

/** 当前登录流程的中继 ID；未在登录作用域内为 undefined，显式直连为 null。 */
export function currentLoginRelayId() {
  return als.getStore()?.relayId;
}

/** 按 relayId 解析登录通道 fetcher；relayId 空 / 中继不可用返回 null（= 直连）。 */
export async function loginFetchByRelayId(relayId) {
  const id = String(relayId || "").trim();
  if (!id) return null;
  try {
    const { getRelay } = await import("../store/relays-store.js");
    const { relayFetch } = await import("../relays/client.js");
    const relay = await getRelay(id);
    if (relay && relay.enabled !== false) {
      return (url, init) => relayFetch(relay, url, init);
    }
  } catch {
    // 中继存储不可读：回落直连（错误会在请求层显形，不静默换道）
  }
  return null;
}
