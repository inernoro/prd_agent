#!/usr/bin/env bash
# CI checks the checkout. Hooks inspect the index so unstaged edits cannot mask a new file.
set -euo pipefail
if [[ "${1:-}" == --staged ]]; then
  files=$(git diff --cached --name-only --diff-filter=ACMR -- 'changelogs/*.[mM][dD]')
elif (( $# )); then
  files=$(printf '%s\n' "$@")
else
  files=$(git ls-files -- 'changelogs/*.[mM][dD]')
fi
if [[ -n "$files" ]]; then
  printf '%s\n' "$files" >&2
  echo "已停用本地 changelog 碎片。请在提交和 PR 说明变更，重要取舍关联 CDS 决策。" >&2
  exit 1
fi
