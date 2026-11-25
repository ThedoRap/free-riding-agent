/**
 * amazonquick —— 模型表（Amazon Quick / AWS AIDP）。
 *
 * 逐字移植参考实现 quick2api internal/models/models.go:19-93 的 Catalog：
 * 6 个规范 id、agent_mode（agentMode）、thinking_effort（thinkingEffort）、
 * 上游 model id（upstreamModelId）全部照抄。
 *
 * ── 字段与参考实现的对照
 *   · id / name / contextWindow / maxOutputTokens 直接对应。
 *       name 是本仓展示用的可读名（参考实现没有模型显示名）。
 *   · desc 是本仓目录条目的说明字段（UI 展示用），写的是该条的默认
 *     模式与思考强度 —— 这两个值同时也落成 agentMode / thinkingEffort，
 *     此处只是给前端看的人话，不是第二份事实来源。
 *   · agentMode / thinkingEffort / upstreamModelId 是**路由事实**：
 *     它们与 id 的对应关系只能有一份，models/amazonquick.js 直接读本文件，
 *     不手抄第二遍（改一处忘另一处 = 静默打到错误的模式上）。
 *   · 参考实现的 OwnedBy = "amazon-quick" 在本仓由 family/channel 表达，不落字段。
 *
 * ── 为什么 SupportsToolCall / SupportsImages 都不落字段
 *   参考实现六个模型都是 SupportsToolCall=true / SupportsImages=true，那是
 *   「上游 Quick 支持」。本仓的工具调用走文本协议（gateway/amazonquick-chat.js +
 *   amazonquick-toolparser.js），能力由请求里的 tools 决定，与模型条目无关；
 *   SupportsToolCall 在本仓也没有读取方。图片输入（image_url / input_image /
 *   image 块）已支持：经官方三步附件投递（gateway/amazonquick-attachments.js）
 *   上传并投递进会话，对话帧只带附件元数据；能力同样与模型条目无关。
 *   两个都不落字段：目录是模型页与客户端读的能力声明，写一个没有运行时效力的位
 *   只会让人以为存在第二份事实来源。
 *
 * ── 隐藏的 advanced 模式
 *   参考实现 models.go:238-243 接受 `advanced` / `quick-advanced` 作为 agent_mode，
 *   但它不在 Catalog 里（不进 /v1/models）。本文件同样不列它，解析逻辑见
 *   models/amazonquick.js::resolveAmazonQuickModel。
 */
export const amazonquickModels = [
  {
    id: "quick-haiku-5.5",
    name: "Quick Haiku 5.5",
    desc: "fast 模式 · 思考关闭",
    agentMode: "fast",
    thinkingEffort: "off",
    upstreamModelId: "us.anthropic.claude-haiku-5-5",
    contextWindow: 1000000,
    maxOutputTokens: 64000,
  },
  {
    id: "quick-sonnet-5.5",
    name: "Quick Sonnet 5.5",
    desc: "balanced 模式 · 思考关闭",
    agentMode: "balanced",
    thinkingEffort: "off",
    upstreamModelId: "us.anthropic.claude-sonnet-5-5",
    contextWindow: 1000000,
    maxOutputTokens: 64000,
  },
  {
    id: "quick-sonnet-5.5-thinking",
    name: "Quick Sonnet 5.5 Thinking",
    desc: "balanced 模式 · 思考 high",
    agentMode: "balanced",
    thinkingEffort: "high",
    upstreamModelId: "us.anthropic.claude-sonnet-5-5",
    contextWindow: 1000000,
    maxOutputTokens: 64000,
  },
  {
    id: "quick-opus-5.5",
    name: "Quick Opus 5.5",
    desc: "smart 模式 · 思考关闭",
    agentMode: "smart",
    thinkingEffort: "off",
    upstreamModelId: "us.anthropic.claude-opus-5-5",
    contextWindow: 1000000,
    maxOutputTokens: 64000,
  },
  {
    id: "quick-opus-5.5-thinking",
    name: "Quick Opus 5.5 Thinking",
    desc: "smart 模式 · 思考 high",
    agentMode: "smart",
    thinkingEffort: "high",
    upstreamModelId: "us.anthropic.claude-opus-5-5",
    contextWindow: 1000000,
    maxOutputTokens: 64000,
  },
  {
    id: "quick-opus-5.5-max",
    name: "Quick Opus 5.5 Max",
    desc: "smart 模式 · 思考 max",
    agentMode: "smart",
    thinkingEffort: "max",
    upstreamModelId: "us.anthropic.claude-opus-5-5",
    contextWindow: 1000000,
    maxOutputTokens: 64000,
  },
];
