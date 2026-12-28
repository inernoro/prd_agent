#!/usr/bin/env bash
# scripts/release-prepare.sh
#
# 准备版本说明。按上次已核实的版本标签（首次按归档提交）到 HEAD 核对变更，
# 只提交版本范围、用户说明及已有历史。不打标签、不推送，不代表正式上线。
# --dry-run 展示同一范围和待写说明。--skip-assemble 仅保留参数兼容。
#
#   bash scripts/release-prepare.sh 1.9.0 --notes-file /tmp/release-notes.md
#   bash scripts/release-prepare.sh 1.9.0 --notes-file /tmp/release-notes.md --dry-run
#   bash scripts/release-prepare.sh 1.9.0 --notes-stdin     # 从 stdin 读 notes
#   bash scripts/release-prepare.sh 1.9.0 --no-notes        # 跳过 notes（不推荐，弹窗会无内容）
#
# notes 文件格式：每行一个 bullet（不带 "- " 前缀），脚本会自动包成：
#   > **用户更新项**
#   > - 第一条
#   > - 第二条

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHANGELOG="$SCRIPT_DIR/CHANGELOG.md"
HISTORY="$SCRIPT_DIR/scripts/lib/changelog_history.py"

# ── 颜色输出 ─────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
log_info()    { echo -e "${BLUE}[INFO]${NC} $*"; }
log_success() { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()    { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error()   { echo -e "${RED}[ERR]${NC} $*" >&2; }

# ── 参数解析 ────────────────────────────────────────────────────
VERSION=""
NOTES_FILE=""
NOTES_FROM_STDIN=false
NO_NOTES=false
DRY_RUN=false
SKIP_ASSEMBLE=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --notes-file)  NOTES_FILE="$2"; shift 2 ;;
    --notes-stdin) NOTES_FROM_STDIN=true; shift ;;
    --no-notes)    NO_NOTES=true; shift ;;
    --dry-run)     DRY_RUN=true; shift ;;
    --skip-assemble) SKIP_ASSEMBLE=true; shift ;;
    -h|--help)
      sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      log_error "未知选项：$1"
      exit 1
      ;;
    *)
      if [[ -z "$VERSION" ]]; then
        VERSION="$1"
        shift
      else
        log_error "多余参数：$1"
        exit 1
      fi
      ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  log_error "用法：bash scripts/release-prepare.sh <version> [--notes-file <path> | --notes-stdin | --no-notes] [--dry-run]"
  exit 1
fi

# 规范化版本号（剥掉 v 前缀）
if [[ "$VERSION" == v* ]]; then VERSION="${VERSION:1}"; fi
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([\-+][0-9A-Za-z\.\-]+)?$ ]]; then
  log_error "版本号格式不对：'$VERSION'（应为 1.2.3 或 v1.2.3）"
  exit 1
fi
TAG_NAME="v$VERSION"
TODAY="$(TZ=Asia/Shanghai date +%Y-%m-%d)"

cd "$SCRIPT_DIR"

# ── 前置校验 ────────────────────────────────────────────────────
if [[ ! -f "$CHANGELOG" ]]; then
  log_error "找不到 $CHANGELOG"
  exit 1
fi

if ! grep -q '^## \[未发布\]' "$CHANGELOG"; then
  log_error "$CHANGELOG 里找不到 '## [未发布]' 标记，无法定位插入点"
  exit 1
fi

if grep -Fq "## [$VERSION]" "$CHANGELOG"; then
  log_error "$CHANGELOG 里已存在 '## [$VERSION]'，疑似重复发版"
  exit 1
fi

if ! $DRY_RUN && git rev-parse "$TAG_NAME" >/dev/null 2>&1; then
  log_error "git tag '$TAG_NAME' 已存在，疑似重复发版"
  exit 1
fi

if ! $DRY_RUN && ! git diff --quiet HEAD 2>/dev/null; then
  log_error "工作区有未提交改动，本脚本只会提交 CHANGELOG.md。"
  log_error "你的其他改动会留在工作区，紧接的 ./quick.sh release 会因为 'git diff --quiet HEAD' 失败而 abort。"
  log_error "请先 stash / commit / 丢弃这些改动再来："
  git status --short
  exit 1
fi

# 至少要有一种 notes 来源
if [[ -z "$NOTES_FILE" ]] && ! $NOTES_FROM_STDIN && ! $NO_NOTES; then
  log_error "请用 --notes-file <path> / --notes-stdin / --no-notes 之一指定 release notes 来源"
  exit 1
fi

# ── 读取 notes ──────────────────────────────────────────────────
NOTES_TEXT=""
if $NO_NOTES; then
  log_warn "选择了 --no-notes，桌面端更新弹窗的本版块将无内容（不推荐）"
elif $NOTES_FROM_STDIN; then
  log_info "从 stdin 读取 release notes（按 Ctrl-D 结束）..."
  NOTES_TEXT="$(cat)"
elif [[ -n "$NOTES_FILE" ]]; then
  if [[ ! -f "$NOTES_FILE" ]]; then
    log_error "notes 文件不存在：$NOTES_FILE"
    exit 1
  fi
  NOTES_TEXT="$(cat "$NOTES_FILE")"
fi

# 把 notes 包成 "> - …" 形式；忽略空行；已经带 "- " / "* " / "> " 前缀的剥掉再统一加
build_notes_block() {
  local raw="$1"
  if [[ -z "$raw" ]]; then return 0; fi
  echo "> **用户更新项**"
  while IFS= read -r line; do
    # 去掉前后空白
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" ]] && continue
    # 跳过用户自己写的 "> **用户更新项**" 头
    if [[ "$line" =~ ^\>?\ ?\*\*用户更新项\*\* ]]; then continue; fi
    # 剥掉已有的列表前缀（用 case 避免 glob 把 "* " 解析成通配）
    case "$line" in
      "> - "*) line="${line:4}" ;;
      "> * "*) line="${line:4}" ;;
      "> "*)   line="${line:2}" ;;
      "- "*)   line="${line:2}" ;;
      "* "*)   line="${line:2}" ;;
    esac
    echo "> - $line"
  done <<< "$raw"
}

NOTES_BLOCK="$(build_notes_block "$NOTES_TEXT")"

if $SKIP_ASSEMBLE; then
  log_warn "--skip-assemble 已无需指定，始终核实 Git 版本范围。"
fi
args=(--prepare "$VERSION" --date "$TODAY")
if $DRY_RUN; then args+=(--dry-run); fi
printf '%s' "$NOTES_BLOCK" | python3 -B "$HISTORY" "${args[@]}"
if $DRY_RUN; then exit 0; fi

git add -- CHANGELOG.md
git commit --only -m "docs(release): 备料 v$VERSION CHANGELOG" -- CHANGELOG.md
python3 -B "$HISTORY" --verify-release "$VERSION"

log_success "CHANGELOG 已就位：## [${VERSION}] - ${TODAY}"
echo
log_info "请 review 一下："
log_info "  git log -1 --stat"
log_info "  head -40 CHANGELOG.md"
echo
log_info "确认无误后跑下面这条完成 tag + push："
log_info "  ./quick.sh release $VERSION"
