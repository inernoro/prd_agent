---
name: cds-deploy-pipeline
version: 1.0.4
description: Deploys code to an existing CDS branch, monitors readiness, runs layered smoke tests, fetches container logs, and diagnoses deploy failures (the hot path of CDS lifecycle). Activates when the user wants to push and verify on the grey/灰度 environment, inspect logs from a deployed branch, debug a failing deploy, restart a profile, or check live grey-env status. CDS operations run through cdscli. Authorized Git push and CI proceed independently of preview load or site choice. Does NOT handle initial project onboarding, tech-stack scanning, or cds-compose.yml generation — those belong to cds-project-scan (cold path). Does NOT handle credential setup or CDS self-update — those belong to cds (core). Trigger phrases include "部署到灰度", "deploy pipeline", "推送并测试", "灰度状态", "容器报错", "看容器日志", "deploy 失败", "帮我看看 cds 报错", "重启 api", "冒烟测试", "/cds-deploy", "/cds-debug", "/cds-smoke".
---

# CDS 部署流水线

> **版本**：v1.0.4 | **状态**：已落地 | **触发**：`/cds-deploy`、`/cds-debug`、`/cds-smoke`、"部署到灰度"、"看容器日志"、"deploy 失败"

> **热路径定位**：高频 / 每天 N 次。已部署项目的"代码 → 灰度 → 验证 → 排错"闭环。
> 还没接入 CDS 的新项目 → 走 `cds-project-scan`（冷路径）。
> 配置认证 / env / Key / CDS 服务自更新 → 走 `cds`（核心）。

涉及 `exec_dep.sh`、`fast.sh`、nginx、静态产物或生产 workflow 时，必须先读 `doc/rule.platform.production-release-safety.md`。CDS 的 running/smoke 只证明灰度部署层，不能替代公网 HTML、入口资源和真人页面验收。

## 交付与选站分开判断

**高负载只提示，不阻塞 Git 推送。** `instance recommend` 是预览建议，不是 Git、CI、PR 的准入检查。只要求推送时不查 CDS，不创建预览或发布。沿用用户授权、分支保护、测试和仓库既有提交规则。若推送本身会触发未获授权的正式发布，须先遵守对应发布约束。

1. **交付代码**。用户已授权推送且本地检查通过，先 `git push` 到约定的功能分支，核对远端完整 SHA 并跟踪 CI。即使 CDS 负载高、不可达、未授权或站点未定，也继续这一步。不要把含 CDS 解析与触发的 `cdscli deploy` 当成唯一推送途径。
2. **准备预览**。已要求预览时，在 CDS 拉取、创建或部署前执行 `cdscli instance recommend`，可与 CI 并行。优先用户指定站点，其次沿用已核对项目绑定的当前实例。出现 `high`，说明负载、可能排队和可用备选，沿用当前已授权目标，无需等待用户选站或等待负载降到阈值以下。`unknown` 只表示采样未知，不推断过载或准入成功。
3. **只触发一次**。核对目标项目、分支、提交和构建产物。先查 webhook 是否已为该 SHA 创建部署，已受理就跟踪原运行，尚未受理才按项目约定触发一次。拒绝、排空、限流、容量、权限和健康检查按服务端真实结果处理。请求超时先回查，禁止盲目重发或跨站重放。
4. **仅暂停受影响环节**。目标确实不明确、无权写入或要切换到未获同意的备用时，保留已推送结果，仅就必要选择或授权询问用户。严禁自动切站。经确认换站后，按 `cds` 核心技能执行 `instance list`、`instance check <实例ID>`、`instance use <实例ID>`。已登记的集群成员使用经核对的统一授权和项目绑定，不向未核实地址转发密钥。重新查询分支、profile、依赖和预览 URL，不复用其他站点 ID。
5. **分别验收**。报告推送 SHA、CI、预览运行编号与实际可见版本、正式发布各自状态。预览沿用同一提交 CI、预构建、漂移与公网入口验收。正式发布及 CDS 自更新走各自的独立授权、审批和安全门禁。

例：主用负载 109%，功能分支已获推送与预览授权且绑定明确。推送并核对 SHA，提示“当前站点负载 109%，预览可能排队，继续使用当前站点”，跟踪同 SHA 的 CI 和原部署。仅凭该读数不得要求选站。

## 本技能处理 / 不处理

| 处理 | 不处理（去对应技能） |
|---|---|
| `git push` + CDS pull + deploy + 等待就绪 | 新项目首次接入（`cds-project-scan`） |
| 容器日志 / 操作历史 / `container-exec` 诊断 | 生成 `cds-compose.yml`（`cds-project-scan`） |
| 分层冒烟测试（L1 无认证 / L2 代码 / L3 认证 API） | 配 `AI_ACCESS_KEY` / 项目 Key（`cds`） |
| 重启 profile / 重置错误状态 / 清理孤儿容器 | 更新 CDS 服务本体（`cds` 的 self-update） |
| 灰度环境状态总览（哪些分支在跑、容量、端口） | |

## 触发判定

满足任一即进入本技能：

- 用户说"**部署**到灰度"、"**推送并测试**"、"**看看** cds 报错"、"**重启** api"、"**冒烟**"
- 用户传命令：`/cds-deploy`、`/cds-debug`、`/cds-smoke`
- 已经有 `branchId` 或灰度 URL 出现在上下文里
- 用户在抱怨 deploy 失败、容器跑不起来、401、502、灰度卡死

歧义场景（用户只说"cds"，没说接入也没说调试）→ 让 `cds` 分诊器先反问。

## 快速开始

Git 推送可独立进行，CDS 操作走共享的 cdscli（位于 `cds` 技能下，单一来源）：

```bash
CLI="python3 $(git rev-parse --show-toplevel)/.claude/skills/cds/cli/cdscli.py"

# 仅当尚未推送、已核对目标且不会重复触发时使用一键全链路
$CLI deploy                              # git push + pull + deploy + ready + smoke

# 拆步骤
$CLI branch list                         # 看灰度环境状态
$CLI branch deploy <branchId>            # 触发部署 + 轮询
$CLI branch logs <id> --profile api --tail 200
$CLI branch exec <id> --profile api 'curl -s http://localhost:5000/api/x'
$CLI smoke <branchId>                    # 分层冒烟
$CLI diagnose <branchId>                 # 状态+日志+env+history 一次抓
$CLI help-me-check <branchId>            # diagnose + 根因分析 + 修复建议
```

> 不要手写 curl。CLI 处理了 Cloudflare UA ban、SSE 解析、JSON 嵌套转义、跨 Bash 调用变量丢失。

## 三大场景

### 场景 1：日常迭代部署

```bash
$CLI deployment-run list --project <projectId>  # 已推送时先按分支和 SHA 查已有部署
```

`cdscli deploy` 内部一条龙：`git push → CDS pull → 全量 deploy → 轮询就绪 → smoke`。
若已推送，不再执行整条流水线。未发现重复触发风险且只需重部署时用 `$CLI branch deploy <branchId>`。

> 注：cdscli 走全量 deploy（所有 profile），不做"只改后端就只部署 api"的单 profile
> 拆分。需要单 profile 重建时直接调 API（见 [../cds/reference/api.md](../cds/reference/api.md)
> 的 `POST /api/branches/:id/deploy/:profileId`）。

### 场景 2：部署失败排查

```bash
$CLI help-me-check <branchId>
```

输出示例：

```
=== 诊断报告 [trace:a1b2c3d4] ===

分支: main | 状态: error | API=error Admin=running

【根因】api 容器日志末尾出现：
  error CS0103: The name 'Foo' does not exist in the current context
  → C# 编译错误（Program.cs:42）

【修复建议】
  1. 本地 `dotnet build` 复现错误
  2. 修改后单次推送，跟踪同提交的 CI 和部署。若已推送不要再运行 cdscli deploy。

【历史操作】
  最近一次: deploy 失败于 2026-04-18T15:32
  失败步骤: build-api (exit 1)
```

诊断决策树（容器日志 → 根因）详见 [../cds/reference/diagnose.md](../cds/reference/diagnose.md)。

### 场景 3：灰度环境总览

```bash
$CLI --human project list                # 表格视图（--human 是全局选项，放子命令前）
$CLI branch list --project <id>          # 单项目分支
$CLI branch status <branchId>            # 单分支详情
```

输出示例：

```
## 灰度环境状态
**服务器容量**: 3/12 容器运行中

| 分支 | 状态 | API | Admin | 最后访问 |
|------|------|-----|-------|---------|
| claude/fix-xxx | running | :10003 OK | :10004 OK | 5 分钟前 |
```

## 速查表

| 用户说 | CLI 命令 |
|---|---|
| "部署失败了" | `$CLI help-me-check <id>` |
| "容器跑不起来" | `$CLI branch logs <id> --profile api --tail 200` |
| "环境变量是不是少配了" | `$CLI env get --scope <projectId>` + `$CLI branch exec <id> --profile api 'printenv'` |
| "API 返回 401" | 参考 [../cds/reference/auth.md](../cds/reference/auth.md) 双层认证决策树 |
| "灰度什么状态" | `$CLI --human project list` |
| "重启 API" | `$CLI branch deploy <id>`（全量重部署；单 profile 重建调 API `/deploy/:profileId`） |
| "停了不用了" | 调 API `POST /api/branches/:id/stop`，确认不再要再 `DELETE /api/branches/:id`（cdscli 无 branch stop/delete 子命令） |
| "灰度跑的是什么版本" | `$CLI branch status <id>` 看 commitHash + git-log |

## 分层冒烟策略

避免认证问题阻塞整个验证，从无认证到有认证逐层走：

| 层 | 目标 | 命令 |
|---|---|---|
| L1 无认证 | 服务进程在跑 | 直连 `https://<preview>.miduo.org/api/shortcuts/version-check` |
| L2 代码验证 | 改动确实部署上去了 | `$CLI branch exec <id> --profile api 'grep -c NewFunc /app/...'` |
| L3 认证 API | 业务接口通 | 直连预览域名 + `X-AI-Access-Key` + `X-AI-Impersonate: $MAP_AI_USER` |

若变更影响页面、nginx 或静态产物，必须追加 L4 产品表面：GET 最终页面，解析并请求实际入口 JS/CSS，确认状态码、MIME 和非空内容，再交给 `acceptance-checklist` 从真人路径验收。

完整冒烟策略 → [../cds/reference/smoke.md](../cds/reference/smoke.md)

## 预览地址真实来源

必须调用 `/preview-url` 技能，只使用 CDS `/api/branches` 返回的 `previewUrl` / `previewUrls`。CDS 有多个实际入口时全部列出。缺凭据、API 失败或分支未发布时应明确失败，禁止根据 v3 公式、`previewSlug`、分支名或 CDS host 自行拼接。

详见 [../preview-url/SKILL.md](../preview-url/SKILL.md) 与 [../cds/reference/api.md](../cds/reference/api.md)。

## 关联技能

| 想做什么 | 走哪个 |
|---|---|
| 新项目首次接入 CDS / 生成 compose | `cds-project-scan` |
| 配置 `AI_ACCESS_KEY` / 旋转项目 Key | `cds` |
| CDS 服务本体变更后重启 | `cds` 的 `cdscli self update` |
| 反馈 CDS bug / 提 issue | `auto-fix-issues` 技能（`/audit`） |
| 获取最终预览深链 | `preview-url` |
| 页面与静态资源真人验收 | `acceptance-checklist` |
| 正式环境最小发布 | `production-hotfix-release` |

## 参考索引（按需加载）

所有 reference 文档都在 `cds` 技能下复用，不重复维护：

| 文件 | 何时读 |
|---|---|
| [../cds/reference/api.md](../cds/reference/api.md) | CLI 未覆盖、需要直接调 API |
| [../cds/reference/auth.md](../cds/reference/auth.md) | 401 / 403 排查 |
| [../cds/reference/smoke.md](../cds/reference/smoke.md) | 冒烟策略 + container-exec 转义陷阱 |
| [../cds/reference/diagnose.md](../cds/reference/diagnose.md) | 容器日志 → 根因决策树 |
