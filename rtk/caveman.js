// Caveman 注入器：把「少废话」指令追加进最终请求体的 system 消息。
//

import { injectSystemPrompt } from "./systemInject.js";
import { CAVEMAN_PROMPTS, CAVEMAN_LEVELS, normalizeCavemanLevel } from "./cavemanPrompts.js";

export { CAVEMAN_LEVELS, normalizeCavemanLevel };

/** 按档位注入；未知档位回落到 full。返回实际使用的档位（未写入返回 null）。 */
export function injectCaveman(body, format, level) {
  const prompt = CAVEMAN_PROMPTS[normalizeCavemanLevel(level)];
  if (!prompt) return null;
  const written = injectSystemPrompt(body, format, prompt);
  return written ? normalizeCavemanLevel(level) : null;
}
