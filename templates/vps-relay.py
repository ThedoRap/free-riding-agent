#!/usr/bin/env python3
"""Freeload Agent Relay — minimal VPS relay.

Forwards requests described by x-relay-target / x-relay-path to the CodeBuddy
allowlist, optionally binding the outbound connection to an assigned source IP
(x-relay-ip). No third-party dependencies; Python 3.9+ standard library only.

Environment:
  RELAY_TOKEN   shared secret (required in production)
  RELAY_PORT    listen port (default 8788)
  RELAY_BIND    listen address (default 0.0.0.0)
  RELAY_IPS     comma-separated source IPs allowed for x-relay-ip
"""

import ipaddress
import json
import os
import urllib.parse
from http.client import HTTPConnection, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# 目标白名单。
#
# ⚠️ 这份列表必须与 templates/target-policy.js 的 ALLOWED_TARGET_HOSTS 完全一致
# （VPS 中继是独立 Python 进程，无法 import 那个模块；由部署侧生成时对齐）。
# 改一处必须同步另一处，否则「云端中继能转、VPS 中继 400」这种按平台分叉的
# 故障会极难定位。覆盖范围：42 个渠道的聊天 / 用量 / OAuth 续期端点。
ALLOWED_HOSTS = {
    # ── CodeBuddy（腾讯）────────────────────────────────────────
    "copilot.tencent.com", "www.codebuddy.ai", "www.codebuddy.cn",

    # ── CPA 登录/续期出海域（2026-10-27 登录可选中继）────────────
    "auth.x.ai", "api.x.ai", "auth.meta.com", "api.meta.ai",
    "auth.openai.com", "platform.claude.com", "auth.kimi.com", "api.devin.ai",

    # ── 聊天与用量：OpenAI / Anthropic 协议族 ───────────────────
    "api.anthropic.com", "chatgpt.com", "api.kimi.com", "agent-gw.kimi.com",
    "api.cline.bot", "opencode.ai", "ollama.com", "open.bigmodel.cn",
    # Kilo 免费池（与 templates/target-policy.js 严格同步）
    "ai-gateway.kilo.ai",
    "api.z.ai", "zcode.z.ai", "agent.minimaxi.com", "account.minimax.cn",
    "token-plan-cn.xiaomimimo.com", "token-plan-sgp.xiaomimimo.com", "token-plan-ams.xiaomimimo.com",
    # MiniMax 套餐限额 ②（与 target-policy.js 严格同步）：门户域，path 约束
    # 在 TARGET_PATH_PREFIXES 收紧到 /backend/account/token_plan
    "www.minimaxi.com",

    # ── 聊天与用量：各渠道自有协议 ──────────────────────────────
    "kuku.baidu.com", "dumate-svc.baidu.com", "dumate.baidu.com", "www.dumate.cn",
    "www.doubao.com", "accounts.doubao.com",
    "agent.teleai.com.cn", "www.teleai.com.cn", "loomyad.xunfei.cn",
    "xiaohuanxiong.com", "www.xiaohuanxiong.com",
    # LobsterAI（有道）：与 templates/target-policy.js 严格同步
    #（漏加时绑中继的部署聊天全 400 invalid target）
    "lobsterai-server.youdao.com", "lobsterai.youdao.com",
    "api-overmind.youdao.com",
    "autoglm-acceleration-api.zhipuai.cn", "autoglm-api.autoglm.ai",
    "phoenix-gw.alibaba.com", "www.accio.com", "www.accio-ai.com",
    "api.commandcode.ai", "commandcode.ai",
    "gateway.qoder.com.cn", "api1.qoder.sh", "api2.qoder.sh", "api3.qoder.sh",
    "openapi.qoder.com.cn", "openapi.qoder.sh",
    "gateway.qwenwork.cn", "qwenwork.cn",
    "trae-api-cn.mchost.guru", "api5-normal.mchost.guru",
    "core-normal.trae.ai", "grow-normal.trae.ai", "icube-normal.trae.ai",
    "api.trae.cn", "api.trae.com.cn", "www.trae.cn", "www.trae.ai",
    "monkeycode-ai.com", "monkeycode-ai.net", "server.codeium.com",
    "ai.catpaw.meituan.com", "muse.ai",

    # ── 华为云（CodeArts / OfficeAce）────────────────────────────
    "snap-access.cn-north-4.myhuaweicloud.com", "sts.cn-north-4.myhuaweicloud.com",
    "opengw.developer.huaweicloud.com", "codearts.huaweicloud.com",

    # ── 腾讯云（OrcaTerm）────────────────────────────────────────
    "api.orcaterm.cloud.tencent.com", "orcaterm.cloud.tencent.com",
    "lightai.cloud.tencent.com",

    # ── 任务 / 签到 / 用量链路的额外域名 ──────────────────────────
    # 这条链路走登录作用域（tasks-service.js:94 → loginFetchByRelayId），
    # 与聊天不是同一套机制，必须单独列，否则绑了中继点签到会 400。
    "www.workbuddy.cn", "static.workbuddy.cn",
    "acc-1258344699.cos.accelerate.myqcloud.com",
    "agent.minimax.cn", "api.workos.com",
    "passport.baidu.com", "bce.baidu.com",
    "cloud.tencent.com",
    "qoder.com", "qoder.com.cn",
    "www.kimi.com", "www.kimi.ai",
    "catx.nocode.cn",

    # ── Antigravity（Google Cloud Code Assist）──────────────────
    "daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com",
    "oauth2.googleapis.com",
    "antigravity-hub-auto-updater-974169037036.us-central1.run.app",

    # ── Amazon Quick（AWS sso-oidc，2026-11-24）─────────────────
    # 与 templates/target-policy.js 严格同步。登录 /client/register 与
    # 登录+续期的 /token 都打在 oidc.<region>.amazonaws.com；发现与 issuer
    # 两域只出现在浏览器侧链接与注册体里（列入理由同 oauth2.googleapis.com）。
    # 聊天与额度打每账号的 tenant host（<cell>.dp.appintegrations.…，cell 随机），
    # 白名单不许通配 → 绑 HTTP 中继时额度查询会被 400；聊天走 SOCKS5。
    "quick.aws.com", "identitycenter.amazonaws.com",
    "oidc.us-east-1.amazonaws.com", "oidc.us-east-2.amazonaws.com",
    "oidc.us-west-1.amazonaws.com", "oidc.us-west-2.amazonaws.com",
    "oidc.af-south-1.amazonaws.com", "oidc.ap-east-1.amazonaws.com",
    "oidc.ap-south-1.amazonaws.com", "oidc.ap-south-2.amazonaws.com",
    "oidc.ap-northeast-1.amazonaws.com", "oidc.ap-northeast-2.amazonaws.com",
    "oidc.ap-northeast-3.amazonaws.com", "oidc.ap-southeast-1.amazonaws.com",
    "oidc.ap-southeast-2.amazonaws.com", "oidc.ap-southeast-3.amazonaws.com",
    "oidc.ap-southeast-4.amazonaws.com", "oidc.ca-central-1.amazonaws.com",
    "oidc.ca-west-1.amazonaws.com", "oidc.eu-central-1.amazonaws.com",
    "oidc.eu-central-2.amazonaws.com", "oidc.eu-west-1.amazonaws.com",
    "oidc.eu-west-2.amazonaws.com", "oidc.eu-west-3.amazonaws.com",
    "oidc.eu-south-1.amazonaws.com", "oidc.eu-south-2.amazonaws.com",
    "oidc.eu-north-1.amazonaws.com", "oidc.me-south-1.amazonaws.com",
    "oidc.me-central-1.amazonaws.com", "oidc.sa-east-1.amazonaws.com",
    "oidc.il-central-1.amazonaws.com",

    # ── StepCode（阶跃星辰桌面端，2026-12-04）──────────────────
    # 与 templates/target-policy.js 严格同步。平台域是门户大类域，path 约束
    # 在 TARGET_PATH_PREFIXES 收紧到 cli-login / passport / Dashboard 三族。
    "platform.stepfun.com", "platform.stepfun.ai",
    "api.stepfun.com", "api.stepfun.ai",
}
# 高危域的 path 前缀约束。
#
# ⚠️ 必须与 templates/target-policy.js 的 TARGET_PATH_PREFIXES 完全一致。
# 仅校验 host 时，持有 relay token 的人可以把中继当作这些域上任意路径的代理：
# · oauth2.googleapis.com 是 Google 全局 token 端点 → 可借你的出口 IP 做
#   token 交换/爆破，把中继 IP 拖进 Google 风控，反噬你自己的账号；
# · chatgpt.com / muse.ai / trae 控制台还挂着 web 会话与账号 API。
# 未列出的域维持整站放行（它们本身就是专用 API）。
TARGET_PATH_PREFIXES = {
    "oauth2.googleapis.com": ["/token"],
    "chatgpt.com": ["/backend-api/codex"],
    "muse.ai": ["/api/hatch", "/api/session"],
    "www.trae.cn": ["/authorization"],
    # Trae：聊天代理 + 用量/套餐 + OAuth 续期三类路径
    "api.trae.cn": ["/api/agent", "/trae/api", "/api/v1/oauth2"],
    "api.trae.com.cn": ["/api/agent", "/trae/api", "/api/v1/oauth2"],
    # MiniMax 门户站：只放行套餐限额查询前缀（与 target-policy.js 严格同步）
    "www.minimaxi.com": ["/backend/account/token_plan"],
    # StepCode 平台域（门户大类域）：只放行登录握手 / 会话刷新 / Dashboard RPC
    "platform.stepfun.com": ["/api/stdhttp/v1/cli-login", "/passport", "/api/step.openapi.devcenter.Dashboard"],
    "platform.stepfun.ai": ["/api/stdhttp/v1/cli-login", "/passport", "/api/step.openapi.devcenter.Dashboard"],
    # StepCode 推理域：只放行 StepPlan 模型族、排队协议与模型详情（与 target-policy.js 严格同步）
    "api.stepfun.com": ["/step_plan", "/stepcode/v1/queue", "/v1/models"],
    "api.stepfun.ai": ["/step_plan", "/stepcode/v1/queue", "/v1/models"],
}


def path_allowed(hostname, relay_path):
    """高危域只放行指定 path 前缀；未配置约束的域放行任意绝对路径。"""
    prefixes = TARGET_PATH_PREFIXES.get(hostname)
    if not prefixes:
        return True
    for prefix in prefixes:
        if relay_path == prefix or relay_path.startswith(prefix + "/") or relay_path.startswith(prefix + "?"):
            return True
    return False


TOKEN = os.environ.get("RELAY_TOKEN", "")
PORT = int(os.environ.get("RELAY_PORT", "8788"))
BIND = os.environ.get("RELAY_BIND", "0.0.0.0")

# 出口 IP 白名单：支持裸 IP 与 CIDR 两种写法。
#
# 早期版本用精确字符串比对（`source in ALLOWED_IPS`），而部署侧写入的是
# `203.0.113.10/32` 这种 CIDR —— 裸 IP 永远匹配不上，表现是「IP 明明加了
# 但中继仍报 ip not allowed」。这里改为先按 ipaddress 模块规范化再比对。
ALLOWED_IPS_RAW = [ip.strip() for ip in os.environ.get("RELAY_IPS", "").split(",") if ip.strip()]
ALLOWED_NETWORKS = []
for _raw in ALLOWED_IPS_RAW:
    try:
        ALLOWED_NETWORKS.append(ipaddress.ip_network(_raw, strict=False))
    except ValueError:
        # 非法条目忽略，不影响其它条目生效
        pass


def ip_allowed(source):
    """裸 IP 与 CIDR 都支持；白名单为空表示不允许任何指定源 IP。"""
    if not ALLOWED_NETWORKS:
        return False
    try:
        addr = ipaddress.ip_address(source)
    except ValueError:
        return False
    return any(addr in net for net in ALLOWED_NETWORKS)



def json_response(handler, status, payload):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("content-type", "application/json; charset=utf-8")
    # 与 templates/relay-worker-core.js 的 jsonError 同构：带 x-relay-error，
    # 供网关区分「中继拒绝目标」与「上游业务错误」——两者都是 400/403，
    # 混在一起会把「中继白名单是旧实例」误诊成「模型参数不对」。
    handler.send_header("x-relay-error", str(payload.get("error", "")))
    handler.send_header("content-length", str(len(body)))
    handler.send_header("connection", "close")
    handler.end_headers()
    handler.wfile.write(body)


class RelayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # keep systemd journal quiet
        return

    def do_GET(self):
        self.proxy()

    def do_POST(self):
        self.proxy()

    def do_PUT(self):
        self.proxy()

    def do_PATCH(self):
        self.proxy()

    def do_DELETE(self):
        self.proxy()

    def proxy(self):
        target = self.headers.get("x-relay-target", "")
        path = self.headers.get("x-relay-path", "/")
        token = self.headers.get("x-relay-token", "")
        source = self.headers.get("x-relay-ip", "").strip()

        if TOKEN and token != TOKEN:
            return json_response(self, 403, {"error": "forbidden"})
        try:
            parsed = urllib.parse.urlsplit(target)
        except ValueError:
            return json_response(self, 400, {"error": "invalid target"})
        if parsed.scheme not in ("http", "https") or parsed.hostname not in ALLOWED_HOSTS:
            return json_response(self, 400, {"error": "invalid target"})
        if not path.startswith("/") or path.startswith("//") or path.startswith("\\"):
            return json_response(self, 400, {"error": "invalid path"})
        if not path_allowed(parsed.hostname, path):
            return json_response(self, 400, {"error": "invalid path"})
        if source and not ip_allowed(source):
            return json_response(self, 403, {"error": "ip not allowed"})

        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length) if length else None

        skip = {
            "x-relay-target", "x-relay-path", "x-relay-token", "x-relay-ip",
            "host", "connection", "content-length", "transfer-encoding",
        }
        headers = {key: value for key, value in self.headers.items() if key.lower() not in skip}
        headers["Host"] = parsed.netloc

        cls = HTTPSConnection if parsed.scheme == "https" else HTTPConnection
        kwargs = {"timeout": 300}
        if source:
            kwargs["source_address"] = (source, 0)
        conn = cls(parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80), **kwargs)
        try:
            conn.request(self.command, path, body=body, headers=headers)
            upstream = conn.getresponse()
            self.send_response(upstream.status)
            for key, value in upstream.getheaders():
                if key.lower() in ("transfer-encoding", "connection", "content-length"):
                    continue
                self.send_header(key, value)
            self.send_header("transfer-encoding", "chunked")
            self.send_header("connection", "close")
            self.end_headers()
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                self.wfile.write(f"{len(chunk):X}\r\n".encode("ascii") + chunk + b"\r\n")
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except Exception:
            try:
                json_response(self, 502, {"error": "upstream error"})
            except Exception:
                pass
        finally:
            conn.close()


if __name__ == "__main__":
    server = ThreadingHTTPServer((BIND, PORT), RelayHandler)
    server.serve_forever()
