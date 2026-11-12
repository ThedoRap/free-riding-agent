/**
 * 复读重试（2026-11-05，opt-in）。
 *
 * 复读是上游模型的随机性故障：同 prompt 同参数重发，命中概率并不显著下降
 * （温度低时接近确定性解码，更容易复现）。所以重试必须带一点参数扰动，
 * 且只在「客户端还没收到任何字节」时做——非流式请求聚合完才写响应，符合条件；
 * 流式请求命中时客户端早已收到内容，重发会拼成「前半段复读 + 后半段新回答」，
 * 比截断更糟，因此流式路径只截断不重试。
 *
 * 次数由设置页 `loopRetryCount`（0–2，默认 0）控制，0 表示只截断。
 */

export const LOOP_RETRY_MAX = 2;

/**
 * 重试前给请求体加扰动。
 *
 * attempt=1：temperature +0.3（上限 1.0）；缺失时给 0.9。
 * attempt≥2：若已顶到 1.0，第一次重试与第二次就会完全同参（同参重发大概率复现复读），
 * 所以第二次改为向下微调（0.95），保证两次重试的报文不同。
 *
 * ── ★ nudge 参数（2026-11-12，拒绝重试用）
 * 拒绝重试要的不是「扰动温度」，而是「追加一段指令」。
 * 语义必须是 **system + "\n\n" + nudge**（追加），不是替换、不是重新组装 ——
 * 重新组装会再走一次 purge 清洗+注入，变成二次注入，越洗越乱。
 *
 * 支持的 body 形态：
 *   · OpenAI 形：body.messages[role=system].content 存在 → 追加；否则插一条 system
 *   · Anthropic 形：body.system 为字符串 → 追加；为数组 → 追加一个 text 块
 */
export function buildLoopRetryBody(bodyBuffer, attempt = 1, nudge = "") {
  try {
    const obj = JSON.parse(bodyBuffer.toString("utf8"));

    // ── 有 nudge 时：只做「尾部追加」，不改温度
    if (nudge) {
      appendNudge(obj, String(nudge));
      return Buffer.from(JSON.stringify(obj), "utf8");
    }

    // ── 无 nudge：原行为（温度扰动，用于复读重试）
    const current = Number(obj.temperature);
    const base = Number.isFinite(current) ? current : 0.6;
    let next = Math.min(1, Math.round((base + 0.3) * 100) / 100);
    if (attempt >= 2 && next >= 1) next = 0.95;
    obj.temperature = next;
    return Buffer.from(JSON.stringify(obj), "utf8");
  } catch {
    return bodyBuffer;
  }
}

/** 把 nudge 追加到 system 末尾（原地修改 obj）。 */
function appendNudge(obj, nudge) {
  const sep = "\n\n";
  // Anthropic 形：body.system 可能是字符串或 [{type:"text",text}]
  if (typeof obj.system === "string") {
    obj.system = obj.system ? `${obj.system}${sep}${nudge}` : nudge;
    return;
  }
  if (Array.isArray(obj.system)) {
    obj.system.push({ type: "text", text: nudge });
    return;
  }
  // OpenAI 形：messages 里找第一条 system
  if (Array.isArray(obj.messages)) {
    const sys = obj.messages.find((m) => m && (m.role === "system" || m.role === "developer"));
    if (sys) {
      if (typeof sys.content === "string") sys.content = sys.content ? `${sys.content}${sep}${nudge}` : nudge;
      else if (Array.isArray(sys.content)) sys.content.push({ type: "text", text: nudge });
      return;
    }
    obj.messages.unshift({ role: "system", content: nudge });
    return;
  }
  // instructions（Responses 形）
  if (typeof obj.instructions === "string") {
    obj.instructions = obj.instructions ? `${obj.instructions}${sep}${nudge}` : nudge;
  }
}

/** 读取生效的重试次数（deps 优先，其次 config；非法值归 0）。 */
export async function loopRetryLimit(deps = {}) {
  const raw = typeof deps.loopRetryCount === "number" ? deps.loopRetryCount : await readConfiguredRetry();
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(LOOP_RETRY_MAX, Math.floor(n));
}

async function readConfiguredRetry() {
  try {
    const { readConfig } = await import("../config/settings-store.js");
    const config = await readConfig();
    return config.loopRetryCount;
  } catch {
    return 0;
  }
}
