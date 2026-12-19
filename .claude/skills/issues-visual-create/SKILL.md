---
name: issues-visual-create
description: "明确要求 /issues-visual-create、为特定 PR、页面或提交准备或创建视觉验收 GitHub 议题时使用。按 #605 的有效模板保留真实预览、矩阵和十条约束。草稿不发帖。"
---

# 创建视觉验收子 issue

> **版本**：v1.0.0 | **状态**：已落地 | **触发**：`/issues-visual-create`、"创建视觉验收"、"开视觉测试 issue"、"visual test create"

仅在要求准备或创建可由 `/issues-visual-run` 处理的视觉测试 GitHub 议题时使用。仅需草稿就交付模板内容。创建前核对仓库、原有同目标议题和写入授权，不能因推送、设计审查或普通验收请求自动建单。

人工验收清单用 `/uat`，真实预览用 `/preview`，正式执行验收按根规则 §8。协议修改建议归 #605，外发评论需要相应授权。

## 1. 必要输入

先从已有对话、目标 PR、差异、路由与实际预览确认。只询问无法核实且影响测试矩阵的字段，不能虚构业务预期。

| 字段 | 说明 | 示例 |
|---|---|---|
| **测试标的** | PR 号 / commit hash / 页面路由 | `#512` / `a3f5b21` / `/admin/literary` |
| **影响页面/组件** | 至少 1 个具体路由 + 组件名 | `/marketplace`, `MarketplaceTile.tsx` |
| **变更类型** | 新增 / 样式 / 布局 / 交互 / bug 修复 | `样式` |
| **业务用例** | 至少 3 条"角色+任务+预期"路径 | 见模板 §5 |

可选输入：
- 测试账号 / mock 数据约定
- 已知不覆盖范围

## 2. 自动从环境推导

- **预览地址**：调用 `preview-url` 技能，只使用 CDS API 返回的 `previewUrl` / `previewUrls`；多入口全部写入 issue
- **分支**：`git branch --show-current`，保留原始分支名
- **项目身份**：由项目级 CDS 凭据中的 `CDS_PROJECT_ID` 与 API 响应确定，不从目录名推算
- **commit**：默认取 `git rev-parse --short HEAD`

## 3. 执行步骤

1. **校验** 核实下表所需信息、仓库与分支目标。
2. **拉模板** 对照 #605 当前正式模板和 `doc/rule.skill.issues-system.md` 的适用协议，注明实际版本。
3. **填入参数**：自动填预览地址 / 分支 / commit / 标的
4. **受托建单** 写入后回读内容和标签，状态不明先查询已有议题。
   - 标题：`[visual-test] <feature 一句话> @ <branch>`
   - body：填好的模板
   - label：`visual-test:pending`
5. **回执** 返回实际 URL 和标签。`visual-test:pending` 表示等待手动执行，不能承诺自动接单或预计接单时间。

## 4. 标题命名

格式：`[visual-test] {简短特征描述} @ {branch}`

| 推荐 | 反例 |
|---|---|
| `[visual-test] 海鲜市场卡片 hover 态修复 @ fix/marketplace-hover` | `[visual-test] PR 512` |
| `[visual-test] 文学创作面板新增模型徽章 @ feat/literary-model-badge` | `[visual-test] 测试视觉` |

## 5. 硬约束（生成 body 前自检）

- **必须**：预览地址来自 `preview-url` 的 CDS API 实际输出，禁止使用任何历史公式或本地 slugify
- **必须**：§4 硬约束 10 条**完整列出**（不允许"按需精简"——见 #605 元 issue 决议）
- **必须**：§7 失败回报表格的列名与协议对齐：`# / 检查点 / 视口 / 主题 / 截图 / 问题描述 / 严重级`
- **必须**：业务用例 §5 至少 3 条，每条含角色 + 任务 + 预期
- **必须**：§6 "已知不覆盖" 不能为空（防止执行者越界）
- **禁止**：body 出现任何 emoji 字符（CLAUDE.md §0）
- **禁止**：跳过双主题（必填 dark + light）

## 6. 调用工具

- `git rev-parse` / `git branch --show-current` — 取分支与 commit
- `mcp__github__issue_write`（method: create）— 创建 issue
- 可选：`mcp__github__pull_request_read` — 当输入是 PR 号时读 PR 元信息辅助填写

## 7. 失败兜底

- 必要输入仍缺时列出最少待确认项，保留已核实的草稿。
- label 不存在：提示用户先按 #605 评论里的 `gh label create` 脚本建好 4 个 label
- 模板版本对不上：以 #605 当前正文为准；如果用户希望用旧版本，明确说明 + 在子 issue 标注版本号

## 8. 输出

返回给用户：

```
[已创建] #N — [visual-test] xxx
URL: https://github.com/inernoro/prd_agent/issues/N
Label: visual-test:pending
预览: <python3 .claude/skills/cds/cli/cdscli.py --human preview-url 的输出>
状态为等待手动执行，未产生验收结论。
```

## 9. 上下游

- 上游使用 `/preview` 核对真实预览。仅在另有部署授权时处理未部署状态。
- 下游：`/issues-visual-run`（执行者）/ `/handoff`（视觉通过后正式交付）
- 协议演化：#605 评论区
