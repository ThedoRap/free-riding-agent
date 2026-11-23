/**
 * 登录流程的状态机定义（纯数据 + 纯函数，不含任何 HTML）
 *
 * ── 边界（重要）
 * 这个文件只做「状态定义 + 状态迁移」，不做：
 *   · HTTP 调用（那是 flows/*.js 的 fetch 层）
 *   · 轮询调度（旧实现在 accounts.js 的 pollLogin，约 220 行，本任务不重写）
 *   · HTML 渲染（那是 ui/auth-builders.js）
 *
 * 为什么这么切：轮询调度是最难本地验证的部分（要真实上游），
 * 重写风险最高、收益最低。把「状态形状」独立出来，渲染层就能用 mock 驱动
 * 「等待中 → 成功/失败」的视觉状态，而不用等真实流程。
 *
 * ── 状态形状（所有 9 类登录流程共用）
 * {
 *   step:    0 | 1 | 2 | 3     当前步（对应 stepList 的索引）
 *   status:  null | string     一句话状态（给 statusLine）
 *   tone:    "pending" | "success" | "danger"
 *   ...     各流程特有字段（qrUrl / userCode / verificationUri / sent / mode …）
 * }
 */

/** 所有流程共享的基础态 */
export const IDLE = Object.freeze({
  step: 0,
  status: null,
  tone: "pending",
});

/** 状态迁移表：每种流程的「步骤名 + 每步的状态文案」 */
export const FLOW_STEPS = {
  oauth: {
    steps: ["打开授权页", "完成授权", "粘贴回调链接"],
    pending: "等待你在浏览器里完成授权",
    success: "授权完成，正在换取凭据",
    danger: "授权失败",
  },
  "device-code": {
    steps: ["获取设备码", "浏览器授权", "等待入池"],
    pending: "等待你在浏览器里确认",
    success: "已确认，正在入池",
    danger: "设备码已失效",
  },
  "qr-poll": {
    steps: ["生成二维码", "扫码确认", "等待入池"],
    pending: "等待扫码",
    success: "已扫码，正在入池",
    danger: "二维码已过期",
  },
  "sms-otp": {
    steps: ["填手机号", "获取验证码", "验证并登录"],
    pending: "验证码已发送，请查看手机",
    success: "验证通过，正在入池",
    danger: "验证码错误或已过期",
  },
  "paste-oauth": {
    steps: ["打开授权页", "复制本机回调地址", "粘贴授权码"],
    pending: "等待你粘贴授权码",
    success: "授权码已提交",
    danger: "授权码无效",
  },
  /**
   * 浏览器登录 + 粘贴（LobsterAI 粘回调链接 / Capy 粘 __client cookie）。
   * ★ 2026-11-24：这两张卡此前没有步骤指示 —— 用户看到「打开登录页」大蓝条和
   *   「完成登录」并排，不知道先后。三步：开页 → 在浏览器登录并复制 → 粘回来提交。
   */
  "browser-paste": {
    steps: ["打开登录页", "在浏览器登录并复制", "粘贴并完成"],
    pending: "等待你粘贴",
    success: "已提交，正在校验",
    danger: "登录失败",
  },
  officeace: {
    steps: ["打开授权页", "获取授权 URL / 卡密", "提交完成登录"],
    pending: "等待授权 URL 或卡密",
    success: "授权成功，正在入池",
    danger: "授权失败",
  },
  "multi-mode": {
    steps: ["选择登录方式", "完成该方式验证", "等待入池"],
    pending: "等待你完成验证",
    success: "登录成功",
    danger: "登录失败",
  },
  platform: {
    steps: ["选择平台 / 通道", "登录或粘贴凭据", "发现套餐并入池"],
    pending: "等待登录或粘贴凭据",
    success: "登录成功，正在发现套餐",
    danger: "登录失败",
  },
  generic: {
    steps: ["开始登录", "完成授权", "入池"],
    pending: "等待完成授权",
    success: "登录成功",
    danger: "登录失败",
  },
};

/**
 * 状态机：给定「当前态 + 事件」→ 新态。
 * 纯函数，不产生副作用，便于单元测试与 mock 驱动。
 *
 * 事件：
 *   { type: "start" }              开始（step → 1）
 *   { type: "step", step: n }      显式推进到第 n 步
 *   { type: "pending", text }      等待中
 *   { type: "success", text }      成功（step 推到末步 + 1）
 *   { type: "fail", text }         失败
 *   { type: "reset" }              重置
 *   { type: "patch", data }        合并流程特有字段（qrUrl / userCode / sent …）
 */
export function reduceFlow(state, event, kind = "generic") {
  const spec = FLOW_STEPS[kind] || FLOW_STEPS.generic;
  const cur = state || IDLE;

  switch (event?.type) {
    case "reset":
      return { ...IDLE };
    case "start":
      return { ...cur, step: 1, status: spec.pending, tone: "pending" };
    case "step": {
      const n = Math.max(0, Math.min(spec.steps.length, Number(event.step) || 0));
      return { ...cur, step: n, status: event.text || cur.status, tone: cur.tone || "pending" };
    }
    case "pending":
      return { ...cur, status: event.text || spec.pending, tone: "pending" };
    case "success":
      return { ...cur, step: spec.steps.length, status: event.text || spec.success, tone: "success" };
    case "fail":
      return { ...cur, status: event.text || spec.danger, tone: "danger" };
    case "patch":
      return { ...cur, ...(event.data || {}) };
    default:
      return cur;
  }
}

/** 取某流程类型的步骤名（渲染层用） */
export function stepsOf(kind) {
  return (FLOW_STEPS[kind] || FLOW_STEPS.generic).steps;
}

/**
 * 从状态算「当前应当显示的步骤索引」。
 * 成功时返回 steps.length（全部完成），失败时停在当前步。
 */
export function currentStepIndex(state, kind) {
  const spec = FLOW_STEPS[kind] || FLOW_STEPS.generic;
  if (!state) return 0;
  if (state.tone === "success") return spec.steps.length;
  return Math.max(0, Math.min(spec.steps.length - 1, Number(state.step) || 0));
}
