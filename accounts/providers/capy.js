/**
 * capy —— Capy（capy.ai）渠道常量。
 *
 * Capy **不是 chat 接口，是 agent 线程协议**：
 *   Clerk `__client` cookie → 60s JWT → /app/* REST
 *   注册设备 → 派生子线程 → 发消息 → 轮询 /events → 删线程
 *
 * 协议实现见 gateway/capy.js（会话/线程）、capy-chat.js（OpenAI 适配）、
 * capy-device.js（设备隧道）、capy-realtime.js（增量订阅）。
 *
 * ★ chat.format 必须是 "capy"（不是 "openai"）：上游没有 chat 端点，
 *   一条请求要跑完「建线程 + 轮询 + 删线程」整个回合。gateway/upstream.js
 *   的分派按这个 id 走专用通道。
 *
 * ★ auth 是 "cookie"，但存的**不是**站点 Cookie 串，而是 Clerk 的 `__client`
 *   一个值（JWT）。账号 meta 里另存 orgId / deviceId / deviceToken（见
 *   server/api/remote-login.js 的 capyCompleteHandler）。
 */
export const capy = {
  id: "capy",
  label: "Capy",
  family: "capy",
  channel: "capy",
  host: "api.capy.ai",
  auth: "cookie",
  chat: {
    // 没有真正的 chat 端点；这里给线程 REST 的 base，仅供展示
    baseUrl: "https://api.capy.ai/app/orgs/{org}/jams",
    // 上游只在回合结束时给完整结果；非流式由通道内部聚合
    forceStream: true,
    format: "capy",
  },
  signInUrl: "https://capy.ai/sign-in",
  headers: {},
};
