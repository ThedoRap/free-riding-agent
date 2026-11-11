# 小浣熊桌面端登录奖励与积分包（2026-10-30）

目标：官网 `/download/catalog?platform=windows-x64` 当前下载的 1.1.5 Windows 安装包。NSIS 内含 `app-64.7z`，进一步取出的 Electron ASAR `package.json` 为 `@raccoon/office-desktop` 1.1.5，`clientName = raccoon-work`。

## 官方桌面身份

- `X-Client-Name: raccoon-work`
- `X-Client-Platform: desktop-windows`（按运行平台映射）
- `X-Client-Version: 1.1.5`
- `X-Client-Page: background`（无页面上下文时）

网关不再使用 `xhx2api/0.1.0` 作为伪造 UA。

## 桌面首登奖励

官方 `desktopLogin.js` / `webLogin.js`：

- 授权参数含 `login_source=desktop`、`appname=办公小浣熊客户端`。
- loopback 模式再带 `desktop_callback=loopback`、loopback `redirect` 与 64 位 hex `state`。
- 授权码仍走 `login_with_authorization_code`，但按桌面渠道归账。

`desktop + loopback` 同时满足两件事：保留桌面首登奖励归账；避免 `office-raccoon://` 被浏览器静默丢弃后拿不到回调链接。

仅带桌面请求头重复调用 `GET /api/web/office/v3/setting_info`，在未走过桌面授权的账号上不会补发 3000 分。因此网关：

1. 新登录统一使用上述 desktop + loopback 参数。
2. 登录后调用 setting_info，并以 `/api/web/points/v2/bills?type=income` 出现 `event_name=桌面端登录奖励` 为唯一到账判据。
3. 已存在该收入则不重复领取；未出现则如实报失败，不把签到成功写成 3000 分已到账。
4. 旧的网页授权账号需重新走一次桌面授权链才能补领，不能凭签到接口伪造自动成功。

## 每日 300 积分包

- 每日 00:00 发放 300，`daily_grant`，每笔有自己的 `grant_at/expire_at`。
- 当日登录后有效期延长至 7 天，因此当前可用限时额度通常是多笔 300 的叠加，不是一个每日总数。
- `桌面端登录奖励` 是独立 3000 永久发放，与 `新人注册礼包` 分开；二者均无 `expire_at`。
- 页面逐笔展示发放时间、金额与各自到期时间；不推算单包剩余量。
- 主额度不再被历史累计消耗覆盖；`可用积分` 合计行标 `summary:true`，不参与账号到期排序。
