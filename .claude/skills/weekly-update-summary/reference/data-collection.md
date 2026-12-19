# 数据收集命令

> 被 SKILL.md Phase 2 引用。依次执行以下 6 组 git 命令收集原始数据。

## 2.0-pre 浅克隆闸（必须先跑，在下面任何 git 命令之前）

浅克隆会让 2.0 写出的 `COMMITS_FILE` 少算，且不报错。**这道闸必须排在 2.0 之前**——
2.0 那条 `git log` 就是提交集本身的来源，等它跑完再拦已经晚了。判据与用法见 SKILL.md
Phase 2 开头那段（`--check-shallow-only`，退出码 `0` 放行 / `2` 先补历史 / `3` 没查成 /
其余一律拒绝）。

**闸红过、补完历史之后，必须从 2.0 重跑，不是从 2.1。** `COMMITS_FILE` 是 2.0 写的，
2.1 只是 `wc -l` 读它；只重跑 2.1 读到的还是那份截断的旧文件，数字一个都不会变。

## 2.0 边界准备

> **核心原则**：
>
> 1. 只统计默认主干分支，不使用 `--all`
> 2. 使用 **提交时间** `"%cd"`，并配合 `--date=short` 输出 `YYYY-MM-DD`
> 3. 只按日期文本过滤：`MONDAY <= date <= SUNDAY`
> 4. 不做时区换算，不再用 `--since/--until` 作为最终边界判断

```bash
# 前置条件见 SKILL.md 纪律 2。只读场景不能为统计更新当前仓库。
: "${BASELINE_SHA:?缺少核实过的远端主干提交}"
set -o pipefail
REPORT_TMP=$(mktemp -d) || exit 1
COMMITS_FILE="$REPORT_TMP/weekly-commits.tsv"
PRS_FILE="$REPORT_TMP/weekly-prs.tsv"

git log "$BASELINE_SHA" --format="%cd%x09%H%x09%an%x09%s" --date=short | \
  awk -F '\t' -v s="$MONDAY" -v e="$SUNDAY" '$1 >= s && $1 <= e' > "$COMMITS_FILE" || exit 1
```

## 2.1 提交总量

```bash
COMMIT_COUNT=$(wc -l < "$COMMITS_FILE" | tr -d ' ')
cut -f1,2,4 "$COMMITS_FILE"
```

## 2.2 去重文件/行数统计

使用首尾提交间的一次净差分。按提交累加 `--shortstat` 会重复计算同一文件和行。

仅有真实提交时做净差分。首条为根提交时核实后与空树对比。无法读取父提交时按 [边界处理](edge-cases.md) 补齐历史或标记统计缺口。

```bash
FIRST_COMMIT=$(tail -n 1 "$COMMITS_FILE" | cut -f2)
LAST_COMMIT=$(head -n 1 "$COMMITS_FILE" | cut -f2)

# 失败或未知历史须查清原因，不能把失败当作零改动。
STATS=$(git diff --shortstat "$FIRST_COMMIT^..$LAST_COMMIT") || exit 1

echo "$STATS"
# 输出格式: "325 files changed, 37362 insertions(+), 5449 deletions(-)"
```

## 2.3 PR 列表与深度分析

**Step 1 — 优先用 GitHub PR 元数据确定“哪些 PR 真正落到默认主干”**：

> **为什么**：`git log --merges` 只能看到 merge commit，看不到 fast-forward / rebase merge 到主干的 PR。
>
> **正确口径**：
>
> 1. 只取 `base = DEFAULT_BRANCH` 且 `merged = true` 的 PR
> 2. 对每个 PR，取其最终落地主干的 SHA（优先 `merge_commit_sha`）
> 3. 按纪律 3 检查落地 SHA 是否在锁定基线内。用本地 `git show -s --format="%cd" --date=short <sha>` 判定是否属于 `MONDAY ~ SUNDAY`

```bash
# 建议优先使用 GitHub MCP / gh / GitHub API 获取：
# - pr.number
# - pr.title
# - pr.base.ref
# - pr.merged
# - pr.merge_commit_sha
#
# 然后对每个候选 PR 执行：
git show -s --format="%cd%x09%H%x09%s" --date=short "$LANDING_SHA"
```

**Step 1 fallback — 如果拿不到 GitHub 元数据，再退化为主干 first-parent merge commits**：

```bash
git log "$BASELINE_SHA" --first-parent --merges --format="%cd%x09%H%x09%s" --date=short | \
  awk -F '\t' -v s="$MONDAY" -v e="$SUNDAY" \
    '$1 >= s && $1 <= e && $3 ~ /^Merge pull request #[0-9]+ /' > "$PRS_FILE" || exit 1
```

**Step 2 — 获取 PR 列表**：

```bash
while IFS=$'\t' read -r PR_DATE HASH SUBJECT; do
  PR_NUM=$(printf "%s" "$SUBJECT" | grep -oE '#[0-9]+' | head -1 | tr -d '#')
  TITLE=$(git log "$HASH^2" --oneline -1 --format="%s" 2>/dev/null)
  COMMITS=$(git log "$HASH^1..$HASH^2" --oneline 2>/dev/null | wc -l | tr -d ' ')
  echo "#$PR_NUM ($COMMITS commits) | $TITLE"
done < "$PRS_FILE"
```

> 如果使用 GitHub 元数据拿到的是 fast-forward / rebase merge，可能不存在 `HASH^2`。此时标题应直接使用 PR title，commit 数通过 GitHub PR metadata 或其它可验证方式补齐。

**Step 3 — 深读每个 PR 的实际 commits**（见纪律 2）：

```bash
while IFS=$'\t' read -r PR_DATE HASH SUBJECT; do
  PR_NUM=$(printf "%s" "$SUBJECT" | grep -oE '#[0-9]+' | head -1 | tr -d '#')
  echo "=== PR #$PR_NUM ==="
  git log "$HASH^1..$HASH^2" --oneline 2>/dev/null | head -10
done < "$PRS_FILE"
```

> **为什么必须深读**：merge commit 标题往往是 PR 分支的最后一次 commit 消息（可能是 merge/fix），不代表 PR 的真实主题。例如 PR #201 标题为 `remove: delete TAPD template`，但实际包含 25 个 commits 的 ECharts 报告系统重构。

## 2.4 贡献者统计

```bash
cut -f3 "$COMMITS_FILE" | sort | uniq -c | sort -rn
```

## 2.5 提交类型分布

```bash
cut -f4 "$COMMITS_FILE" | \
  sed 's/(.*//; s/:.*//' | sort | uniq -c | sort -rn
```

归入标准类别：`feat` / `fix` / `refactor` / `docs` / `chore` / `perf` / `ui` / `style` / `test` / `ci`。中文开头或无前缀的归入 "中文 commit / 无前缀"。

## 2.6 每日提交分布

```bash
cut -f1 "$COMMITS_FILE" | sort | uniq -c
```

对每天标注重点方向（分析当天 commit 消息中的关键词聚类）。
