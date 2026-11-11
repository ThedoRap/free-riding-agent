# Kimi Code 桌面端协议核对（2026-10-30）

目标：`D:\Kimi Code\resources\app.asar`，版本 1.2.0，SHA-256 `942858417caefa2d9980218db3e51b9c47699824c96965bcafb7f16bf45c6145`。

## 静态证据

- REA 应用分析：`ev_9ca339d4935a3e48698b3992f216f68eccdddc68957d85023928c7fb283db595`。调用方取消后保留部分结果，不能据此声称全图覆盖。
- 另外按 ASAR 原始 offset 提取 `out/screenshot-CT9AOv7C.cjs`、`release-channel-Be3VBwaC.cjs`、`protocol-BdnEEX3f.cjs`，逐文件 SHA-256 与包内 integrity 一致。下述协议来自这些逐字源码，而不是仅靠静态图推断。
- ASAR 对几个 node-pty 原生可执行文件的 integrity 与磁盘 companion 不一致；本次只读取 JavaScript，未采信这些原生文件。

## OAuth 与身份

- `client_id = 17e5f671-d194-4dfb-9706-5516cb48c098`。
- 默认：`https://auth.kimi.com` + `https://api.kimi.com/coding/v1`。
- global：`https://auth.kimi.ai` + `https://api.kimi.ai/coding/v1`。
- 设备码和 refresh_token 请求都带 `kimi-code-desktop/<version>`、`X-Msh-*` 与同一 deviceId。
- `/me`、`/models`、`/usages` 只有 `Authorization: Bearer` 和 `Accept: application/json`，默认超时 8 秒。

## 模型与聊天

桌面 `yxe()`：

- `protocol === "anthropic"` → `betaApi: true`，聊天走 SDK `beta.messages.create`，即 `/beta/messages`。
- `protocol === "response"` → OpenAI Responses，走 `/responses`。
- 目录未声明 protocol/betaApi 时不得擅自升级 beta；默认 Anthropic `/messages`。

2026-10-30 线上真实账号 `/models` 返回 6 项：`kimi-for-coding`、`kimi-for-coding-highspeed`、`k3`、`k3-256k`、`k3.1-pro`、`k3.1-pro-highspeed`，均未给 `protocol` 字段。

实网小请求：

- `POST /coding/v1/beta/messages` → 404 `resource_not_found_error`。
- `POST /coding/v1/messages` → 200，正常 Anthropic SSE。

因此网关按模型保存并透传 `betaApi`，只对显式 beta 模型切 beta；缺省模型保留 `/messages`。

## 用量

`GET /usages` 主形状为 `usages.limit_5h / limit_7d / limit_month_total / limit_month_code`，每项 `{used_ratio, reset_time}`；另解析 `boosterWallet` 的 BOOSTER 余额与月度消费限制。旧 `usage.limit/remaining + limits[]` 只作兼容兜底。
