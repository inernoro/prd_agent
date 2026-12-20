---
name: dev-setup
description: "核对项目依赖、按授权恢复开发环境或进行本地联调。只查状态不安装、不启服务。触发词：/dev-setup、搭建开发环境、核对开发依赖、本地联调。"
---

# 开发环境搭建与联调

> **版本**：v1.0.0 | **状态**：已落地 | **触发**：`/dev-setup`、"搭建开发环境"、"核对开发依赖"、"本地联调"

## 选择本次目标

| 任务 | 完成条件 |
|---|---|
| 只读检查 | 说明目标模块、当前系统和 shell、已有版本、缺失依赖及证据。不安装、不改配置、不启动或停止服务。 |
| 搭建或恢复 | 在获准环境内准备缺少的依赖，复用已有安装。核验版本、构建与所需服务就绪状态。 |
| 联调 | 在正确版本和身份下重现问题，核对最早偏差。获准修复后重跑原路径和相关回归，列明缺口。 |

## 依赖与执行边界

- 用项目清单、锁文件和 CI 核对实际版本，按操作系统发现安装位置。只处理当前检出存在的模块。前端用对应模块声明的 pnpm，首次构建用 `pnpm install --frozen-lockfile`。不全局安装最新版。
- `prd-api` 使用 .NET 8。先 `dotnet --info`，首次或依赖变化时 `dotnet restore`，然后 `dotnet build --no-restore`。保留退出码，再摘录错误与新增警告。常规测试使用 `dotnet test PrdAgent.sln --filter "Category!=Integration&Category!=Manual"`。特殊测试按完整名称点选并确认依赖和费用。
- `prd-admin` 使用 `pnpm tsc --noEmit`、`pnpm lint` 和适用测试，CSS 改动另跑构建。检查前端运行环境与实际代理目标。未运行的检查标明原因。
- 本地按需使用仓库的 `quick.sh`、`quick.ps1` 或开发 compose。先核对端口、依赖和现存实例。数据库、缓存和远端服务分别检查连通、认证和业务读回，不用单个健康码代替完整验证。
- `.claude/hooks/session-start.sh` 仅在特定远端条件下工作。项目设置未注册该钩子，文件存在不能证明它已运行。它可能安装依赖、激活不同版本、按名称停止代理或运行构建，不能在只读检查中启动。`scripts/setup-hooks.sh` 会写入 Git 钩子，须明确要求安装才使用。
- 沙箱能力按实际探测确认。遇到网络、代理、证书或权限限制时依组织策略处理。只回收本任务创建且身份可核实的资源，不按端口或名字清理进程。

## 配置核对

只检查必要变量的配置状态与目标范围。已有配置及个人文件保持原状，密钥不能写入仓库、示例、日志或对话。以下为开发配置参考，实际生效值以目标服务为准。

| 环境变量 | 映射到 | 默认值 | 说明 |
|---------|--------|--------|------|
| `MongoDB__ConnectionString` | `MongoDB:ConnectionString` | `mongodb://localhost:27017` | MongoDB 连接串 |
| `MongoDB__DatabaseName` | `MongoDB:DatabaseName` | `prdagent` | 数据库名 |
| `Redis__ConnectionString` | `Redis:ConnectionString` | `localhost:6379` | Redis 连接串 |
| `Jwt__Secret` | `Jwt:Secret` | (dev 有默认值) | JWT 签名密钥，>=32 字节 |
| `ASPNETCORE_ENVIRONMENT` | - | `Production` | 设为 `Development` 开启调试 |

## 真实诊断

使用 [api-debug](../api-debug/SKILL.md) 区分业务身份和 CDS 身份，核实获准的 `MAP_AI_USER`，不指定管理员。只读诊断不自动改代码、切模型、付费、重启或部署。

按同一请求的时间、关键断言和脱敏日志定位失败阶段。涉及 LLM 时核对是否实际调用、输入是否完整、解析结果与真正发送的模型是否一致、上游响应和耗时。多步流程需核对相邻步骤的输入输出，不据最终报错推断根因。保留首次失败与复验结果。用户路径交付须遵守仓库验收约定。
