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

/** 重试前给请求体加扰动：temperature +0.3（上限 1.0），缺失时给 0.9。 */
export function buildLoopRetryBody(bodyBuffer) {
  try {
    const obj = JSON.parse(bodyBuffer.toString("utf8"));
    const current = Number(obj.temperature);
    obj.temperature = Number.isFinite(current) ? Math.min(1, Math.round((current + 0.3) * 100) / 100) : 0.9;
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
