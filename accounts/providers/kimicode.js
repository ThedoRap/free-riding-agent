/**
 * kimicode —— KimiCode（Kimi Code 桌面端 / Kimi For Coding 订阅）渠道常量。
 *
 * 协议逆向自 D:\\Kimi Code\\Kimi Code.exe（app.asar v1.2.0，2026-10-30）：
 *   聊天  POST https://api.kimi.com/coding/v1/messages（默认；betaApi 模型走 /beta/messages）
 *   用量  GET  https://api.kimi.com/coding/v1/usages
 *   目录  GET  https://api.kimi.com/coding/v1/models
 * 详见 gateway/kimi-coding.js 头注释。
 *
 * 与 kimiwork 的区别（两者都叫 Kimi，但是**两套账号体系**，不能合并）：
 *   · kimicode —— Kimi Code 订阅（OAuth 设备码，sk-kimi 级别额度），走 coding 端点
 *   · kimiwork —— Kimi 桌面客户端账号（Connect RPC + WORK API Key），走 agent-gw
 */
export const kimicode = {
  id: "kimicode",
  label: "KimiCode",
  family: "kimicode",
  channel: "kimicode",
  host: "api.kimi.com",
  auth: "kimicode",
  chat: {
    baseUrl: "https://api.kimi.com/coding/v1/messages",
    forceStream: true,
    format: "anthropic",
  },
  headers: {
    "anthropic-version": "2023-06-01",
    Accept: "text/event-stream",
  },
};
