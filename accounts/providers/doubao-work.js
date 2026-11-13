/**
 * doubao-work —— 渠道常量。
 *
 * 豆包「工作模式」（web 客户端）纯 Cookie 渠道：
 *   Cookie → POST https://www.doubao.com/chat/completion（自有 SSE 事件词表）
 *   额度   → POST /alice/commerce/sale/subscription/quota/summary/
 *   签到   → POST /alice/ug/campaign/landing/checkin
 *
 * 协议实现见 gateway/doubao-work.js。
 *
 * ★ chat.format 必须是 "doubao-work"（不是 "openai"）：上游 SSE 是豆包自有
 *   词表（CHUNK_DELTA / STREAM_CHUNK / SSE_REPLY_END），不是 OpenAI chunk。
 *   gateway/upstream.js 的 callSpecialProvider 按这个 id 走专用通道。
 */
export const doubaoWork = {
  id: "doubao-work",
  label: "豆包工作 Doubao Work",
  family: "doubao",
  channel: "doubao-work",
  host: "www.doubao.com",
  auth: "cookie",
  chat: {
    baseUrl: "https://www.doubao.com/chat/completion",
    // 上游只吐 SSE；非流式由通道内部聚合（callDoubaoWorkChat 已处理）
    forceStream: true,
    format: "doubao-work",
  },
  headers: {},
};
