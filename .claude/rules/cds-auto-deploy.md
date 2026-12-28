---
paths:
  - "cds/src/routes/{github-webhook,deployment-runs}.ts"
  - "cds/src/services/{github-webhook-*,deploy-dispatch-*}.ts"
  - "cds/web/src/components/deployment/ActiveDeployment.tsx"
  - ".claude/skills/{cds-deploy-pipeline,preview-url}/SKILL.md"
  - ".github/workflows/branch-image.yml"
---

# CDS 分支自动部署

**一句话**：已启用自动部署的项目先核对当前提交的部署结果，避免重复部署。
**什么时候撞上**：查询部署、推送分支、排查 webhook、调整部署状态展示或交付预览入口时。

- 只查状态、日志或入口时保持只读。根规则 §5 授权范围内才推送。查看 `githubRepoFullName`、`githubAutoDeploy`、`pushFilter`、目标分支和当前 SHA。核实事件投递、实际部署记录、运行指纹与入口可达性。
- 已触发时复用该次运行，等待实际终态。无记录先查 webhook、过滤器和对应 Checks。仅对未关联、明确关闭自动部署或分支被过滤的项目，在已委托部署时按 [部署技能](../skills/cds-deploy-pipeline/SKILL.md) 处理。不能从查询推导部署、改配置或正式发布授权。
- 按根规则 §11 查询全部公开入口，亲自验证所交付页面与流程，不猜域名。查不到时报告当前状态、原因及待验证项。编译、测试和运行分别按 [验证依据](cds-first-verification.md) 说明。

## Dashboard 反馈

已打开的 Dashboard 通过 `GET /api/branches/stream` 订阅状态，自动展示新分支卡、构建动画和拉取、构建、启动、就绪各阶段。按 `branch.githubRepoFullName` 区分 GitHub 自动分支与手动分支，前者用 GitHub 图标。断线不取消服务端任务。无需刷新即可见变化，未关联或投递异常要显示可理解的提示与恢复动作。

## 历史背景

2026 年 4 月，PR #450 已为关联仓库接通推送部署。一次交付仍要求用户在手动部署和本地启动之间选择。核对 webhook 与当前提交的部署记录，就能判断是否已有任务在运行，也能避免重复触发。
