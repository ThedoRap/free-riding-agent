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

ALLOWED_HOSTS = {
    "copilot.tencent.com", "www.codebuddy.ai", "www.codebuddy.cn",
    # CPA 登录出海域（2026-10-27 登录可选中继）：固定 HTTPS 域，无通配
    "auth.x.ai", "api.x.ai", "auth.meta.com", "api.meta.ai",
    "auth.openai.com", "platform.claude.com", "auth.kimi.com", "api.devin.ai",
}
TOKEN = os.environ.get("RELAY_TOKEN", "")
PORT = int(os.environ.get("RELAY_PORT", "8788"))
BIND = os.environ.get("RELAY_BIND", "0.0.0.0")

# 出口 IP 白名单：支持裸 IP 与 CIDR 两种写法。
#
# 早期版本用精确字符串比对（`source in ALLOWED_IPS`），而部署侧写入的是
# `10.255.254.160/32` 这种 CIDR —— 裸 IP 永远匹配不上，表现是「IP 明明加了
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
