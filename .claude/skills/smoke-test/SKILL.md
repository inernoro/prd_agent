---
name: smoke-test
description: "为指定模块生成链式 curl 脚本或在获准目标执行 API 冒烟。生成脚本不触发远端操作，分支健康检查走 CDS。触发词：/smoke、生成接口冒烟脚本、跑模块冒烟。"
version: 1.0.1
---

# 模块 API 冒烟

> **版本**：v1.0.1 | **状态**：已落地 | **触发**：`/smoke`、"生成接口冒烟脚本"、"跑模块冒烟"

## 何时使用

明确要验证一个模块的 API 时，核对真实 Controller、路由、DTO、身份和预期业务结果。只要求脚本时交付可运行的链式 curl 脚本、必要输入和逐步断言，不发请求。要求执行时只在授权目标上运行并回报实测结果。CDS 分支健康检查优先用 `cds` 技能的 `cdscli smoke <branchId>`。

## 目标与授权

- 本地服务核实 `SMOKE_TEST_HOST` 和端口。远端执行前标明目标、环境和可能影响。CDS 从正确的实例查询项目、分支 ID 和已发布公开入口，按项目与路由选择，保留全部入口，不按名称推导或直接取第一条。
- 控制面与业务面分别鉴权。只在核实的 MAP 业务目标使用其 `AI_ACCESS_KEY`、已授权的 `MAP_AI_USER` 和对应请求头 `X-AI-Access-Key`、`X-AI-Impersonate`。不猜账号、不遍历用户、不借用管理员或另一层的凭据。认证不足就报告缺口。
- 默认只读。创建、更新、触发、删除、发信、权限变更和计费调用均需相应授权。非本地环境须明确警示，生产不可照搬测试写入。

## 脚本与结果契约

1. 从实际接口挑出能揭示失败的最短业务路径，先验证依赖和只读入口。认证交给受控客户端或受保护的请求头输入，不将密钥写入脚本、命令参数、跟踪输出或日志。拒绝把认证头跟随重定向发往其他主机。
2. 脚本自包含，使用 `set -euo pipefail` 和有限超时。检查传输退出码、HTTP 状态、响应类型、业务成功与关键字段，避免把 SPA 返回的 HTML 当作接口成功。只展示脱敏断言与失败步骤。
3. 获准写入时用 `smoke-test-` 加本次唯一标识。仅从成功响应提取真实 ID（如用 `jq -er` 校验非空字符串），绑定目标和本次创建记录。创建后读回、按授权测试更新与关键业务行为，校验最终状态和权限。ID 不可靠时停止后续写入。
4. 清理只覆盖本次获准创建且归属可证的资源。预设失败或中断时的清理路径，保留原失败状态，读回确认无残留。禁止按前缀批删，不能确认时报告残留与恢复方法。

## 选择检查点

以下只用于定位，执行前以现有路由及授权为准。涉及高风险操作时优先使用隔离环境与只读断言。

| 模块 | Controller | 关键测试点 |
|------|-----------|-----------|
| automations | AutomationRulesController | CRUD + toggle + trigger + event-types + action-types |
| open-platform | OpenPlatformController | 应用 CRUD + webhook 配置 + 密钥轮换 |
| users | UsersController | 列表 + 详情 |
| mds (模型管理) | ModelGroupsController | 模型组 CRUD + 平台列表 |
| authz | AuthzController | 角色列表 + 权限分配 |
| logs | LogsController | LLM 日志查询 |
| visual-agent | VisualAgentController | 工作区列表 + 会话 |
| defect-agent | DefectAgentController | 模板 CRUD + 缺陷提交 |

## 证据边界

API 冒烟只证明已执行的接口断言。容器内检查只用于诊断。涉及发布、nginx、静态站或页面异常时先读 `doc/rule.platform.production-release-safety.md`。API smoke 通过后继续使用 `preview-url` 与 `acceptance-checklist`，验证公网 HTML、入口资源与真实用户路径。清单不替代正式验收。生产热修须有指定范围与发布授权。

## 关联技能

| 后续目标 | 技能 |
|---|---|
| CDS 灰度部署与日志 | `cds-deploy-pipeline` |
| 获取真实预览深链 | `preview-url` |
| 页面、资源与真人路径验收 | `acceptance-checklist` |
| 正式环境最小热修 | `production-hotfix-release` |
| 证据与债务交接 | `task-handoff-checklist` |
