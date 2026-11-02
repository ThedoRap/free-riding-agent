#!/usr/bin/env bash
# DuMate 浏览器登录的服务器端环境准备（Debian/Ubuntu）。
#
# 为什么需要：DuMate 的登录态载体是百度 Cookie，上游没有面向三方程序的登录
# 票据接口，只能用一个真实浏览器窗口登录后读它的 Cookie。服务器没有物理显示器，
# 因此需要一块虚拟屏幕（Xvfb）+ 一个能远程看到画面并操作的方式（x11vnc）。
#
# 跑完这个脚本后：
#   1. 虚拟屏幕 :99 常驻（systemd unit `xvfb-dumate`）
#   2. VNC 服务监听 127.0.0.1:5901（5900 常被 docker-proxy 占用，故避开）
#   3. 网关服务带上 DISPLAY=:99，浏览器登录按钮即可用
#
# 安全提示：x11vnc 只绑本机回环。要从外网访问请自己用 SSH 隧道：
#   ssh -L 5901:127.0.0.1:5901 root@<服务器>
# 然后用任意 VNC 客户端连 127.0.0.1:5901。不要直接把 VNC 端口开到公网。
set -eu

DISPLAY_NUM="${DUMATE_XVFB_DISPLAY:-:99}"
SCREEN="${DUMATE_XVFB_SCREEN:-1280x900x24}"
VNC_PORT="${DUMATE_VNC_PORT:-5901}"

echo "==> 检查依赖"
missing=()
command -v Xvfb >/dev/null 2>&1 || missing+=("xvfb")
command -v x11vnc >/dev/null 2>&1 || missing+=("x11vnc")
command -v chromium >/dev/null 2>&1 || command -v google-chrome >/dev/null 2>&1 || missing+=("chromium")
if [ ${#missing[@]} -gt 0 ]; then
  echo "缺少依赖：${missing[*]}"
  echo "请先执行：apt-get update && apt-get install -y ${missing[*]} fonts-wqy-zenhei"
  exit 1
fi

echo "==> 写入 systemd unit（Xvfb 常驻）"
cat >/etc/systemd/system/xvfb-dumate.service <<UNIT
[Unit]
Description=Virtual X display for DuMate browser login
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/Xvfb ${DISPLAY_NUM} -screen 0 ${SCREEN} -nolisten tcp
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

echo "==> 写入 systemd unit（x11vnc，只绑回环）"
cat >/etc/systemd/system/x11vnc-dumate.service <<UNIT
[Unit]
Description=VNC for DuMate browser login (loopback only)
After=xvfb-dumate.service
Requires=xvfb-dumate.service

[Service]
Type=simple
# -localhost 绑 127.0.0.1；-forever 常驻；-shared 允许多次连接；-nopw 因为只走 SSH 隧道
ExecStart=/usr/bin/x11vnc -display ${DISPLAY_NUM} -localhost -forever -shared -nopw -quiet -rfbport ${VNC_PORT}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

echo "==> 启动服务"
systemctl daemon-reload
systemctl enable --now xvfb-dumate.service
sleep 2
systemctl enable --now x11vnc-dumate.service
sleep 2

echo "==> 给网关服务注入 DISPLAY"
ENV_FILE=/etc/freeload-gateway.env
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
if ! grep -q '^DISPLAY=' "$ENV_FILE" 2>/dev/null; then
  printf 'DISPLAY=%s\n' "$DISPLAY_NUM" >>"$ENV_FILE"
fi
UNIT_FILE=/etc/systemd/system/freeload-gateway.service
if ! grep -q "EnvironmentFile=$ENV_FILE" "$UNIT_FILE" 2>/dev/null; then
  sed -i "/^ExecStart=/i EnvironmentFile=$ENV_FILE" "$UNIT_FILE"
  systemctl daemon-reload
fi
systemctl restart freeload-gateway

echo "==> 验证"
systemctl is-active xvfb-dumate.service
systemctl is-active x11vnc-dumate.service
ls -la "/tmp/.X11-unix/X${DISPLAY_NUM#:}" 2>/dev/null || echo "警告：X socket 未找到"
echo
echo "完成。从本机建立 SSH 隧道后，用 VNC 客户端连 127.0.0.1:${VNC_PORT}："
echo "  ssh -L ${VNC_PORT}:127.0.0.1:${VNC_PORT} root@<服务器地址>"
echo
echo "然后在面板点「打开百度登录窗口」，VNC 里完成登录即可。"
