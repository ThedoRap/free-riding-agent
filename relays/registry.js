import { gatewayDir } from "../store/fs-common.js";
import { join } from "node:path";

/**
 * relay 解析（设计 §7.2）：--relay flag > CODEBUDDY_RELAY env > config defaultRelayId > 直连。
 * 跳过 enabled:false 与 mock:true 的记录（显式指向 → 退出码 2 + 明确提示）。
 */

export { gatewayDir };

/**
 * 解析 relay。返回 { mode: "direct" } 或
 * { mode: "relay", relay, warning? }；失败返回 { mode: "direct", error, exitCode: 2 }。
 */
export async function resolveRelay({ relayFlag, config, warn = () => {} } = {}) {
  let relays = [];
  try {
    const { readRelays } = await import("../store/relays-store.js");
    relays = await readRelays();
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  const byId = (id) => relays.find((r) => r.id === id) || null;

  const checkUsable = (relay) => {
    if (!relay) return { ok: false, reason: `未找到 id 为 ${relayFlag} 的中继记录` };
    if (relay.mock) return { ok: false, reason: "该中继为 MOCK_DEMO 演示数据，不能用于实际转发" };
    if (!relay.enabled) return { ok: false, reason: "该中继已停用" };
    return { ok: true };
  };

  // 1. flag
  if (relayFlag) {
    const relay = byId(relayFlag);
    const check = checkUsable(relay);
    if (!check.ok) return { mode: "direct", error: check.reason, exitCode: 2 };
    return { mode: "relay", relay };
  }

  // 2. env：id 或直接 URL
  const envRelay = process.env.CODEBUDDY_RELAY;
  if (envRelay) {
    const asId = byId(envRelay);
    if (asId) {
      const check = checkUsable(asId);
      if (!check.ok) return { mode: "direct", error: check.reason, exitCode: 2 };
      return { mode: "relay", relay: asId };
    }
    if (/^https?:\/\//.test(envRelay)) {
      return {
        mode: "relay",
        relay: { id: null, url: envRelay, token: process.env.CODEBUDDY_RELAY_TOKEN || null, name: "env-url" },
      };
    }
    return { mode: "direct", error: `CODEBUDDY_RELAY=${envRelay} 既不是有效 id 也不是 http(s) URL`, exitCode: 2 };
  }

  // 3. config defaultRelayId（指向停用/mock → 警告并直连，不静默回退）
  const defaultRelayId = config?.defaultRelayId;
  if (defaultRelayId) {
    const relay = byId(defaultRelayId);
    if (!relay) {
      warn(`默认中继 ${defaultRelayId} 不存在，忽略并直连`);
    } else if (relay.mock) {
      warn(`默认中继为 MOCK_DEMO 演示数据，忽略并直连`);
    } else if (!relay.enabled) {
      warn(`默认中继已停用，忽略并直连`);
    } else {
      return { mode: "relay", relay };
    }
  }

  return { mode: "direct" };
}

export const RELAYS_PATH = () => join(gatewayDir(), "relays.json");
