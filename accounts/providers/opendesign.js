/**
 * opendesign —— 渠道常量。
 *
 * OpenDesign（open-design.ai）的 Cloud API：用 API Key 在外部 Agent 里调用套餐额度。
 * 官方声明兼容三种协议（Chat Completions / Responses / Messages），实测
 * `https://amr-link.open-design.ai/v1` 下 /models、/chat/completions、/messages
 * 带 Bearer Key 均可用（未带 Key 返回 401）。
 *
 * 额度扣减倍率（Design Plan）按官方 model-credits 页整理，见 models/catalog/opendesign.js。
 * 套餐到期时间：公开文档未给 API；控制台接口在 amr-api.open-design.ai/api/v1/me
 * （需登录会话，API Key 访问为 401），因此账号可另填控制台 Cookie 用于查额度。
 */
export const opendesign = {
    id: "opendesign",
    label: "OpenDesign",
    family: "opendesign",
    channel: "cloud",
    host: "amr-link.open-design.ai",
    auth: "bearer",
    chat: {
      baseUrl: "https://amr-link.open-design.ai/v1/chat/completions",
      anthropicBaseUrl: "https://amr-link.open-design.ai/v1/messages",
      forceStream: true,
      format: "openai",
    },
    headers: {
      // 聊天是 SSE；该头会随 headersFor 带到本渠道所有请求。目前只用到这里，
      // 若将来把 opendesign 接进「拉取模型」（GET /v1/models）需改成按端点区分。
      Accept: "text/event-stream",
    },
};
