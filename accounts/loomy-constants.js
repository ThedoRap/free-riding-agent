/**
 * Loomy 应用级请求签名常量（AK/SK）。
 *
 * ── 为什么现在内置字面量 ─────────────────────────────────────
 * 这两个值来自官方 Electron 客户端 / 上游开源项目，是随客户端分发的
 * **应用级**密钥，不是用户账号凭据。此前按「源码不留密钥」的通用规范
 * 改成只从环境变量/面板读取，结果是：每次部署都要单独配 env，忘了配
 * 就直接「签名常量未配置」，而面板那个输入框对普通用户毫无意义
 * （没人知道该填什么）。
 *
 * 2026-11-04 按用户要求内置为默认值：开箱可用，不再需要设置页入口。
 * 上游轮换时改这里即可。
 *
 * 取值顺序（见 accounts/login-flows.js 的 loomySigningKey）：
 *   1. 环境变量 `LOOMY_AK_ID` / `LOOMY_AK_SECRET`（部署层可覆盖）
 *   2. 本文件的 DEFAULT_LOOMY_AK_*（内置默认）
 * 环境变量优先，便于上游轮换时不改代码灰度。
 */

/** 内置 AK ID（官方客户端常量）。 */
export const DEFAULT_LOOMY_AK_ID = "2thryby66wxi53sk";

/** 内置 AK Secret（官方客户端常量）。 */
export const DEFAULT_LOOMY_AK_SECRET = "zsak6eadrbawz683wf5r3m2snrwj868r";

/** 两层来源都取不到时的提示（指向「由谁提供」，而不是让用户去猜）。 */
export const LOOMY_AK_MISSING_HINT =
  "Loomy 请求签名常量未配置。内置常量缺失属程序异常，请检查 accounts/loomy-constants.js。";
