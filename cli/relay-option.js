import { resolveRelay } from "../relays/registry.js";
import { readConfig } from "../config/settings-store.js";

/**
 * --relay / CODEBUDDY_RELAY 解析与校验（设计 §3.5 / §7.2）。
 * 优先级：flag > env > config defaultRelayId > 直连。
 */

export async function resolveRelayOption(relayFlag, { stderr } = { stderr: console.error }) {
  const config = await readConfig();
  const warn = (message) => stderr && stderr(`警告：${message}`);
  const result = await resolveRelay({ relayFlag: relayFlag || null, config, warn });
  if (result.error) {
    stderr(result.error);
    return { mode: "direct", exitCode: result.exitCode || 2 };
  }
  return { mode: result.mode, relay: result.relay, exitCode: 0 };
}

/** serve/test/usage 共用：解析 --relay flag 值 */
export function relayFlagFrom(args) {
  const idx = args.indexOf("--relay");
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) return args[idx + 1];
  return null;
}
