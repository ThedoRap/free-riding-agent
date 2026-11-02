/**
 * zcode-bigmodel —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const zcodeBigmodel = {
    id: "zcode-bigmodel",
    label: "ZCode · 智谱 BigModel",
    family: "zcode",
    channel: "bigmodel",
    host: "open.bigmodel.cn",
    auth: "x-api-key",
    chat: {
      baseUrl: "https://open.bigmodel.cn/api/anthropic/v1/messages",
      forceStream: true,
      format: "anthropic",
      // 断点 + metadata.user_id（对齐 zcode-api proxy/body-transformer.ts）：
      // 客户端断点经网关 OpenAI 往返后位置失效，必须由网关按最终前缀重打，
      // 否则上游不建缓存（实测命中 0~37% 且呈随机形态）。见 protocol/anthropic.js。
      anthropicApplyCacheControl: true,
    },
    headers: {
      "anthropic-version": "2023-06-01",
      "User-Agent": "ZCode/3.16.2",
      "x-zcode-app-version": "3.16.2",
      "X-ZCode-Agent": "glm",
      "HTTP-Referer": "https://zcode.z.ai/",
      Accept: "text/event-stream",
    },
    // ZCode 客户端身份头（逐字对齐 zcode-api src/proxy/identity.ts 的 pio 装配顺序）。
    // 上游按这套头做客户端指纹 + 缓存分区；缺 X-Device-Mid（稳定设备标识）时
    // 前缀缓存命中率退化（2026-10-25/26 实测：同 body 同 key，带齐这套头命中
    // 明显优于只发 UA/anthropic-version）。
    identityHeaders: true,
};
