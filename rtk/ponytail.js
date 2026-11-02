// Ponytail 注入器：把「少写代码」指令追加进最终请求体的 system 消息。
//

import { injectSystemPrompt } from "./systemInject.js";
import { PONYTAIL_PROMPTS, PONYTAIL_LEVELS, normalizePonytailLevel } from "./ponytailPrompt.js";

export { PONYTAIL_LEVELS, normalizePonytailLevel };

/** 按档位注入；未知档位回落到 full。返回实际使用的档位（未写入返回 null）。 */
export function injectPonytail(body, format, level) {
  const prompt = PONYTAIL_PROMPTS[normalizePonytailLevel(level)];
  if (!prompt) return null;
  const written = injectSystemPrompt(body, format, prompt);
  return written ? normalizePonytailLevel(level) : null;
}
