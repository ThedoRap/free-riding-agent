/**
 * stepcode-cn —— 阶跃星辰桌面端（国内版，platform.stepfun.com）。
 *
 * 登录 = 官方 CLI 浏览器授权 + 轮询（gateway/stepcode.js），模型凭据是
 * 登录换回的 api_key（64 字符、永不过期、不可刷新）。账号会话（credential.login）
 * 只用于额度/活动 RPC，单独存 meta.oasis 并可刷新。
 *
 * 聊天经 gateway/upstream.js::callSpecialProvider 走 gateway/stepcode.js::callStepcodeChat，
 * 因此通用 chat 字段保持 null。
 */
import { STEPCODE_SITES } from "../../gateway/stepcode.js";

export const stepcodeCn = {
  id: "stepcode-cn",
  label: "StepCode CN",
  family: "stepcode",
  channel: "cn",
  host: "api.stepfun.com",
  userAgent: "stepcode (win32 10.0.26200; x64) stepcode-desktop/1.0.2",
  auth: "bearer",
  // 站点常量只定义在 gateway/stepcode.js（协议模块），这里引用同一份，
  // 避免「登录打 .com、聊天打 .ai」这种两处各写一份的分叉。
  site: STEPCODE_SITES.cn,
  chat: null,
  headers: {},
};
