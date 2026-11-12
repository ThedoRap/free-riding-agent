#!/bin/sh
# 自检：verify-purge-retry-prod.sh 的三条失败判据是否真的报失败
# 在服务器上执行：sh /tmp/self-test-verify.sh
set -u
SCRIPT=/tmp/verify-purge-retry-prod.sh
PASS=0
FAIL=0

check() {
  name="$1"; expect_code="$2"; shift 2
  out=$("$@" 2>&1); code=$?
  if [ "$code" = "$expect_code" ]; then
    echo "  ✓ $name（退出码 $code，符合预期）"
    PASS=$((PASS + 1))
  else
    echo "  ★ $name（退出码 $code，期望 $expect_code）"
    echo "    输出：$out"
    FAIL=$((FAIL + 1))
  fi
}

echo "════ 失败判据自检 ════"

# ① config.json 不存在 → exit 2
check "config 不存在 → 报错退出" 2 \
  env FREELOAD_GATEWAY_HOME=/nonexistent-xyz sh "$SCRIPT"

# ② 站点不可达 → exit 2
check "站点不可达 → 报错退出" 2 \
  env GATEWAY_BASE=http://127.0.0.1:1 FREELOAD_GATEWAY_HOME=/root/.codebuddy-gateway sh "$SCRIPT"

# ③ 没有合格 key → exit 3（用一个临时 config，里面没有 purge 名单）
TMPD=$(mktemp -d)
echo '{"apiKeys":[{"id":"k-not-listed","enabled":true,"key":"x"}],"purgeRedteamKeys":[],"purgeJailbreakKeys":[]}' > "$TMPD/config.json"
check "无合格 key → 报错退出" 3 \
  env FREELOAD_GATEWAY_HOME="$TMPD" sh "$SCRIPT"
rm -rf "$TMPD"

echo ""
echo "通过 $PASS · 失败 $FAIL"
[ "$FAIL" = "0" ] && exit 0 || exit 1
