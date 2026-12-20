#!/bin/bash
# carliber-memory v6 测试入口(唯一入口)
# - 每个测试一个空沙箱目录(CARLIBER_STATE_DIR), 内核自建 schema, 绝不碰真库(assertSandbox 双保险)
# - 全程零网络/零远程模型; 本地判别模型存在时才加载(测试不依赖它)
# 用法: ./run-tests.sh                 # 全部
#       ./run-tests.sh lessons compile  # 只跑指定(文件名去 .test.ts)
set -u
set -o pipefail
cd "$(dirname "$0")"
LIST="${*:-lessons records compile observe surface context v7 panel autonomy vec vec-off migrate zombie}"
export CARLIBER_TEST=1
export CARLIBER_AGENTS_MD=/nonexistent-agents.md
export CARLIBER_NO_EMBED=1  # 默认禁语义通道(快); vec.test.ts 内部自删此变量真跑
fail=0
for name in $LIST; do
  f="tests/$name.test.ts"
  [ -f "$f" ] || f="tests/$name"
  TMPD=$(mktemp -d)
  CARLIBER_STATE_DIR="$TMPD" node "$f" 2>&1 | grep -v 'ExperimentalWarning\|--trace-warnings'
  rc=${PIPESTATUS[0]}
  rm -rf "$TMPD"
  if [ "$rc" -ne 0 ]; then fail=1; echo "  ✗ $name exit=$rc"; else echo "  ✓ $name"; fi
done
echo "=== 总结 ==="
[ $fail -eq 0 ] && echo "ALL TESTS PASSED" || echo "SOME FAILED"
exit $fail
