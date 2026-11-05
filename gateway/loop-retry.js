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
 */
export function buildLoopRetryBody(bodyBuffer, attempt = 1) {
  try {
    const obj = JSON.parse(bodyBuffer.toString("utf8"));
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
