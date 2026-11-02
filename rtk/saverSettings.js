// 输出侧节省器（提示词注入）参数解析：caveman / ponytail 的开关与档位。
// 总开关与 RTK 一致——请求头 x-token-saver: off 时全部关闭。
// 取值优先 deps（测试注入），其次 config.json。

import { readConfig } from "../config/settings-store.js";
import { normalizeCavemanLevel } from "./cavemanPrompts.js";
import { normalizePonytailLevel } from "./ponytailPrompt.js";

/** @returns {{ caveman: string|null, ponytail: string|null }} 未启用时为 null */
export async function saverSettingsFor(req, deps = {}) {
  if (String(req?.headers?.["x-token-saver"] || "").toLowerCase() === "off") {
    return { caveman: null, ponytail: null };
  }
  let config = {};
  try {
    config = await readConfig();
  } catch {
    config = {};
  }
  const pick = (configKey, depsKey) => (deps[depsKey] !== undefined ? deps[depsKey] : config[configKey]);
  return {
    caveman: pick("cavemanEnabled", "cavemanEnabled") === true
      ? normalizeCavemanLevel(pick("cavemanLevel", "cavemanLevel"))
      : null,
    ponytail: pick("ponytailEnabled", "ponytailEnabled") === true
      ? normalizePonytailLevel(pick("ponytailLevel", "ponytailLevel"))
      : null,
  };
}
