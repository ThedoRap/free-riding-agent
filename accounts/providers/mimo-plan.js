/**
 * mimo-plan —— 小米 MiMo Token Plan 渠道常量。
 *
 * 官方支持 OpenAI（/v1/chat/completions）与 Anthropic（/anthropic/v1/messages）双协议；
 * 鉴权使用 Token Plan 专属 API Key（tp- / ttp- 开头）。
 */
export const mimoPlan = {
  id: "mimo-plan",
  label: "MiMo Plan",
  family: "mimo",
  channel: "token-plan",
  host: "token-plan-cn.xiaomimimo.com",
  auth: "bearer",
  chat: {
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1/chat/completions",
    anthropicBaseUrl: "https://token-plan-cn.xiaomimimo.com/anthropic/v1/messages",
    forceStream: true,
    format: "openai",
  },
  headers: {
    Accept: "text/event-stream",
  },
};
