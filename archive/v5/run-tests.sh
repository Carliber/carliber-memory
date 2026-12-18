#!/bin/bash
# carliber-memory v5 测试入口(唯一入口)
# - 每个测试一个空沙箱目录(内核自建 schema; CARLIBER_STATE_DIR), 绝不碰真库(gate.ts 守卫双保险)
# - CARLIBER_Q4_URL 指向死端口: 拨号链全部快速失败, 测试不依赖 67 服务器; 本地 bge 存在时兜底链会被真实走到
# 用法: ./run-tests.sh            # 全部
#       ./run-tests.sh test-v5-load.ts [more]   # 只跑指定(文件名带扩展名)
set -u
set -o pipefail
cd "$(dirname "$0")"
FILTER='Warning\|--trace\|ExperimentalWarning'
LIST="${*:-test-lessons-v5.ts test-v5-load.ts test-v5-rule.ts test-v5-e2e.ts test-v5-conso.ts test-v5-dsh.ts test-v5-advisor.ts test-v5-pi-host.ts test.mjs e2e-t213.mjs}"
export CARLIBER_Q4_URL="${CARLIBER_Q4_URL:-http://127.0.0.1:9/v1}"
fail=0
for t in $LIST; do
  TMPD=$(mktemp -d)
  CARLIBER_STATE_DIR="$TMPD" node "extension/$t" 2>&1 | grep -v "$FILTER"
  rc=${PIPESTATUS[0]}
  if [ "$rc" -ne 0 ]; then fail=1; echo "  ↑ $t exit=$rc"; else echo "  ✓ $t"; fi
  rm -rf "$TMPD"
done
echo "=== 总结 ==="
[ $fail -eq 0 ] && echo "ALL TESTS PASSED" || echo "SOME FAILED"
exit $fail
