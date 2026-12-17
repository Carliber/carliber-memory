#!/bin/bash
# lessons-v5 测试入口: 沙箱库(真实 schema 空结构) → 共享层单测 + 加载检查 + e2e + DSH 冒烟
set -u
set -o pipefail
cd "$(dirname "$0")"
FILTER='Warning\|--trace\|ExperimentalWarning'
fail=0
for t in test-lessons-v5 test-v5-load test-v5-e2e test-v5-dsh test-v5-rule; do
  TMPD=$(mktemp -d)
  export CARLIBER_STATE_DIR="$TMPD"
  # facts.db/tasks.db 用真实库 schema 建空表(多表, 手建追不完); lessons.db 由 store.ts migrate 自建
  for db in facts tasks; do sqlite3 ~/.local/state/carliber-memory/$db.db ".schema" | sqlite3 "$TMPD/$db.db"; done
  echo "=== $t ==="
  if node extension/$t.ts 2>&1 | grep -v "$FILTER"; then :; else fail=1; echo "  ↑ exit≠0"; fi
  rm -rf "$TMPD"
done
echo "=== 总结 ==="
[ $fail -eq 0 ] && echo "ALL TESTS PASSED" || echo "SOME FAILED"
exit $fail
