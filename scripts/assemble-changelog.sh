#!/usr/bin/env bash
# 兼容旧入口。已迁移仓库不再收集、修改或删除碎片。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
case "${1:-}" in
  ''|--dry-run) ;;
  --help|-h) echo "只读核对 Git 范围。备料用 ./quick.sh release-prepare <version> --notes-stdin"; exit 0 ;;
  *) echo "未知参数 $1" >&2; exit 2 ;;
esac
echo "本地碎片已停用，以下为待核对的 Git 范围。备料用 ./quick.sh release-prepare。" >&2
exec python3 -B scripts/lib/changelog_history.py --dry-run
