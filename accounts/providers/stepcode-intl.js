/**
 * stepcode-intl —— 阶跃星辰桌面端（国际版，platform.stepfun.ai）。
 *
 * 与国内版同构，只换站点。两站账号互不相通（取证报告 §2.1）。
 * 协议实现与登录流程共用 gateway/stepcode.js，通过 provider id 选站点。
 */
import { STEPCODE_SITES } from "../../gateway/stepcode.js";

export const stepcodeIntl = {
  id: "stepcode-intl",
  label: "StepCode Intl",
  family: "stepcode",
  channel: "intl",
  host: "api.stepfun.ai",
  userAgent: "stepcode (win32 10.0.26200; x64) stepcode-desktop/1.0.2",
  auth: "bearer",
  site: STEPCODE_SITES.intl,
  chat: null,
  headers: {},
};
