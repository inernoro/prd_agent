---
name: cds-deploy-pipeline
description: "对已接入 CDS 的分支查询运行状态、诊断失败、执行获准的灰度部署或冒烟。查询不触发部署。新项目接入和生产发布另走专用技能。触发词：/cds-deploy、/cds-debug、/cds-smoke、部署到灰度、看容器日志、deploy 失败。"
version: 1.0.4
---

# CDS 部署流水线

> **版本**：v1.0.4 | **状态**：已落地 | **触发**：`/cds-deploy`、`/cds-debug`、`/cds-smoke`、"部署到灰度"、"看容器日志"、"deploy 失败"

已接入项目的灰度部署与运行诊断。项目扫描用 `cds-project-scan`，授权、环境配置与 CDS 自更新用 `cds`。

涉及 `exec_dep.sh`、`fast.sh`、nginx、静态产物或生产 workflow 时，必须先读 `doc/rule.platform.production-release-safety.md`。CDS 的 running/smoke 只证明灰度部署层，不能替代公网 HTML、入口资源和真人页面验收。

## 交付与选站分开判断

**高负载只提示，不阻塞 Git 推送。** `instance recommend` 是预览建议，不是 Git、CI、PR 的准入检查。只要求推送时不查 CDS，不创建预览或发布。沿用用户授权、分支保护、测试和仓库既有提交规则。若推送本身会触发未获授权的正式发布，须先遵守对应发布约束。

1. **交付代码**。用户已授权推送且本地检查通过，先 `git push` 到约定的功能分支，核对远端完整 SHA 并跟踪 CI。即使 CDS 负载高、不可达、未授权或站点未定，也继续这一步。不要把含 CDS 解析与触发的 `cdscli deploy` 当成唯一推送途径。
2. **准备预览**。已要求预览时，在 CDS 拉取、创建或部署前执行 `cdscli instance recommend`，可与 CI 并行。优先用户指定站点，其次沿用已核对项目绑定的当前实例。出现 `high`，说明负载、可能排队和可用备选，沿用当前已授权目标，无需等待用户选站或等待负载降到阈值以下。`unknown` 只表示采样未知，不推断过载或准入成功。
3. **只触发一次**。核对目标项目、分支、提交和构建产物。先查 webhook 是否已为该 SHA 创建部署，已受理就跟踪原运行，尚未受理才按项目约定触发一次。拒绝、排空、限流、容量、权限和健康检查按服务端真实结果处理。请求超时先回查，禁止盲目重发或跨站重放。
4. **仅暂停受影响环节**。目标确实不明确、无权写入或要切换到未获同意的备用时，保留已推送结果，仅就必要选择或授权询问用户。严禁自动切站。经确认换站后，按 `cds` 核心技能执行 `instance list`、`instance check <实例ID>`、`instance use <实例ID>`。已登记的集群成员使用经核对的统一授权和项目绑定，不向未核实地址转发密钥。重新查询分支、profile、依赖和预览 URL，不复用其他站点 ID。
5. **分别验收**。报告推送 SHA、CI、预览运行编号与实际可见版本、正式发布各自状态。预览沿用同一提交 CI、预构建、漂移与公网入口验收。正式发布及 CDS 自更新走各自的独立授权、审批和安全门禁。

例：主用负载 109%，功能分支已获推送与预览授权且绑定明确。推送并核对 SHA，提示“当前站点负载 109%，预览可能排队，继续使用当前站点”，跟踪同 SHA 的 CI 和原部署。仅凭该读数不得要求选站。

## 按目标选择操作

复用当前项目宿主下的 `cds/cli/cdscli.py`。下文用 `cdscli` 表示该入口。按实例查询实际项目、分支、运行记录与 profile，不能从名称或链接推算。只有上下文出现地址或分支编号时不触发任何操作。

| 目标 | 范围与完成证据 |
|---|---|
| 查询状态、日志或排查失败 | 只读核对 `branch status`、`deployment-run diagnose`、必要的 `branch logs`。只取本次脱敏错误、失败阶段与下一步，不自动修改、推送、重试或重启。 |
| 环境或认证问题 | 使用 `cdscli env get --scope <projectId> --metadata-only` 查看授权范围内的键名与元数据。只报告所需项是否存在，运行态另行核实。见[双层鉴权](../cds/reference/auth.md)。 |
| 已有分支冒烟 | 核对测试作用域和授权后运行 `cdscli smoke <branchId>`。不附带部署、写入测试数据或切换用户。 |
| 灰度部署 | 核实目标和预期 SHA。已绑定自动部署时先查对应 DeploymentRun，跟踪已有运行。要求重部署已有提交时只触发一次 `branch deploy <branchId>`。 |
| 单个服务操作 | 明确目标和影响范围。只操作已获准的 profile，见 [API](../cds/reference/api.md)。不能用整分支重部署替代单服务重启，停止也不包含删除。 |
| 正式发布或热修 | 另按 `cds-release` 或 `production-hotfix-release` 的授权、CI、回滚与公网验证条件执行。灰度授权不延伸到生产。 |

`cdscli deploy` 可能推送代码、拉取并全量部署。仅在这些动作都已获准且没有同一提交的自动部署时使用。超时先查本次记录，不盲目重放。核实运行提交、预构建来源、就绪状态与漂移。诊断不能代替修复，修复后在原目标复验。

已有日志权限时沿用 `branch logs`。只有初始实例 Key 且需要按任务限定预览容器，或用户明确委托临时抽查一张 SQL Server 预览表时，按[临时任务授权](../cds/reference/auth.md#按任务申请临时权限)处理。智能体自己定位分支和服务、说明目的、等待和收回。查表没有匹配授权时停止，不自动发起建库、迁移、部署或写操作。

## 分层冒烟策略

从实际公开入口检查 L1 根路径、L2 无认证 API 的响应类型与结构、L3 已授权的业务断言。逐层标注通过、失败或未测。容器内诊断不能替代公网结果。
若变更影响页面、nginx 或静态产物，必须追加 L4 产品表面：GET 最终页面，解析并请求实际入口 JS/CSS，确认状态码、MIME 和非空内容，再交给 `acceptance-checklist` 从真人路径验收。

完整冒烟策略 → [../cds/reference/smoke.md](../cds/reference/smoke.md)

## 预览地址真实来源

通过 [preview-url](../preview-url/SKILL.md) 查询服务端实际发布的 `previewUrl` / `previewUrls`。保留全部公开入口并逐条匹配目标路由。未发布、授权不足或 API 失败时报告原因，禁止推算地址。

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
