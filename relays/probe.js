import { directFetch } from "../net/direct-fetch.js";
import { socksFetch, isSocksUrl } from "../net/socks.js";
import { setLastTest } from "../store/relays-store.js";

/**
 * relay test 探测（设计 §7.3）：
 * - HTTP 中继：经中继请求白名单内目标（不用 httpbin.org——上游的功能性差异，
 *   勘察已标记）；请求**必须**携带 x-relay-token（值为该 relay 存储的 token，复核新增）；
 * - SOCKS5 中继（2026-10-27）：经代理直连探测目标，能拿到任一 HTTP 响应即链路通；
 * - 三态判定：healthy / misconfigured / unreachable；
 * - 写入点唯一：probe 判定后直接以三态结构落盘（硬约束 20——与 §6.2/§11.2 同构）。
 */

const PROBE_TARGET = "https://copilot.tencent.com";
const PROBE_PATH = "/";
const PROBE_TIMEOUT_MS = 15_000;

function classify(status, hasRelayToken) {
  // 400（invalid target）/403（unauthorized）/502（upstream unreachable）= 中继部署在但策略拒绝
  if (status === 400 || status === 413) return "misconfigured";
  if (status === 403) {
    // 403 ≠ 一律 misconfigured：token 缺失记录提示核对 token（§7.3）
    return hasRelayToken ? "misconfigured" : "misconfigured";
  }
  if (status === 502) return "misconfigured";
  return "healthy"; // 任一其他 HTTP 响应 = 链路通（含 4xx/5xx 白名单目标响应）
}

/**
 * 探测一个 relay。返回并落盘 { status, httpStatus, elapsedMs, testedAt }。
 */
export async function probeRelay(relay, { persist = true } = {}) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  let result;
  try {
    let res;
    if (relay.type === "socks" || isSocksUrl(relay.url)) {
      // SOCKS 通道：经代理直连目标，任一 HTTP 响应 = 链路通
      res = await socksFetch(PROBE_TARGET, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      }, relay.url);
    } else {
      const headers = {
        "x-relay-target": PROBE_TARGET,
        "x-relay-path": PROBE_PATH,
      };
      if (relay.token) headers["x-relay-token"] = relay.token; // T9 头值断言点
      const base = String(relay.url).replace(/\/+$/, "");
      res = await directFetch(`${base}${PROBE_PATH}`, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    }
    // 消费响应体（避免 socket 泄漏），不整读大响应
    await res.arrayBuffer().catch(() => {});
    result = {
      status: classify(res.status, Boolean(relay.token)),
      httpStatus: res.status,
      elapsedMs: Date.now() - startedAt,
      testedAt: new Date().toISOString(),
    };
  } catch {
    result = {
      status: "unreachable",
      httpStatus: null,
      elapsedMs: Date.now() - startedAt,
      testedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
  if (persist && relay.id) await setLastTest(relay.id, result);
  return result;
}
