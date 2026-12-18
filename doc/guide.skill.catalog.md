# 技能百科全书 · 指南

> **版本**：v1.0 | **日期**：2026-07-17 | **状态**：已落地

**一句话**：常用技能按目标分组，名称和适用范围以实际技能文件为准。
**谁该读**：需要选择、编写或维护项目技能的成员。
**读完能做什么**：根据交付目标找到入口，核对技能是否存在、适用以及能否在目标宿主使用。

## 如何发现技能

检查项目的 `.claude/skills/` 与 `.agents/skills/`，读取实际 `SKILL.md` 的 name、description 和正文，软链接按真实来源去重。宿主可见列表、市场安装包和运行实例可能版本不同。以下为常用示例，新技能无需在根规则中重复登记。

## 技能总览（选摘）

| # | 分类 | 技能名 | 触发词 | 一句话说明 |
|---|------|--------|--------|-----------|
| 1 | 常用 | skill-validation | `/validate` | 需求质量评估：8 种气味检测 + 雷同排查 + 七维度评分 |
| 2 | 常用 | cds-plan | `/cds-plan` | 先列阶段、步骤和验收待办，执行时逐项打勾并更新问题和阻塞 |
| 3 | 常用 | risk-matrix | `/risk` | MECE 六维度风险矩阵（正确性/兼容/性能/安全/运维/体验） |
| 4 | 常用 | flow-trace | `/trace` | 说明实际端到端数据流和关键依赖 |
| 5 | 验证 | human-verify | `/verify` | 按风险进行只读交叉审查，列出反例和证据 |
| 6 | 常用 | scope-check | `/scope-check` | 核对文件归属、目标与越界改动 |
| 7 | 部署 | cds-deploy-pipeline | `/cds-deploy` | 区分只读排障与已授权灰度部署，优先复用已有运行 |
| 8 | 验证 | smoke-test | `/smoke` | 生成或按授权执行链式冒烟，检查实际业务断言 |
| 9 | 入口 | preview-url | `/preview` | 从 CDS 查询全部公开入口并核对页面深链 |
| 10 | 常用 | task-handoff-checklist | `/handoff` | 按任务生成包含测试、入口与风险的交接清单 |
| 11 | 报告 | weekly-update-summary | `/weekly` | 按主干与六类关联事实写业务周报，发布和分享分别授权 |
| 12 | 协作 | conflict-resolution | `/resolve` | 核实实际目标分支，按委托预合并并处理冲突 |
| 13 | 文档 | doc-writer | `/doc` | 按项目规范选择文档类型与导读 |
| 14 | 文档 | doc-sync | `/doc-sync` | 检查或同步双索引，保留未核实的失效项 |
| 15 | 辅助 | code-hygiene | `/hygiene` | 10 维度技术债检测（死代码/垫片/残留/冗余等） |
| 16 | 辅助 | deep-trace | `/deep-trace` | 跨层接缝验证（C#→JSON→React 字段/类型/序列化） |
| 17 | 辅助 | llm-visibility | `/visibility` | LLM 调用点合规扫描（禁止空白等待原则） |
| 18 | 辅助 | create-skill-file | `/create-skill` | 生成 SKILL.md 文件 + 质量评分 |
| 19 | 辅助 | cds-project-scan | `/cds-scan` | 检测技术栈 → 生成 CDS docker-compose YAML |
| 20 | 辅助 | theme-transition | `/theme-transition` | 添加 View Transition API 圆形水波纹主题切换动效 |
| 21 | 辅助 | agent-guide | `/help` | Agent 开发新手引导（阶段跟踪 + 技能推荐） |
| 22 | 专项 | map-design | `/map-design` | MAP 后台页面的唯一设计标准：选骨架、用共用件、自动测量，也给 cds-design 出稿用 |
| 23 | 专项 | add-agent-permission | `加权限` | 获准后同步权限枚举、前端类型与角色分配 |
| 24 | 模型 | update-model-size | `更新模型尺寸` | 对照官方资料，仅应用确认的尺寸差异 |
| 25 | 发版 | release-version | `发布版本` | 确认目标与备料，最终确认后发布 |
| 26 | 缺陷 | ai-defect-resolve | `缺陷自动化任务` | 按受托工作流领取单个缺陷并验证回写 |
| 27 | 专项 | remotion-scene-codegen | `优化场景` | 按实际 Remotion 工程生成视频场景代码 |
| 28 | 设计 | ui-ux-pro-max | `设计资料比较` | 未有既定规范时按需查阅风格、可访问性或图表建议 |
| 29 | 发现 | find-skills | `找技能` | 先核对本地候选，评估与安装分开 |
| 30 | 接口 | api-debug | `API 排查` | 按真实身份和目标验证接口 |
| 31 | 开发 | dev-setup | `环境准备` | 按实际环境和授权核对或准备依赖 |

---

## 已完成的合并/清理

### 文档写作技能精简（2026-04-04 合并 → 2026-05-30 再裁剪）

| 原技能 | 操作 | 结果 |
|--------|------|------|
| **doc-writer** | 保留 | `doc/` 目录命名和格式守护（元数据治理），文档写作统一入口 |
| **documentation-writer** | 已删除 | 曾合并入 technical-documentation |
| **technical-writing** | 已删除 | 曾合并入 technical-documentation |
| **user-guide-writing** | 已删除 | 曾合并入 technical-documentation |
| **technical-documentation** | 已删除（2026-05-30） | 与 doc-writer 重叠，本仓库文档统一走 `doc/` 前缀体系；通用文档写作改用 doc-writer |

### 已区分触发词：flow-trace vs deep-trace（2026-04-04）

| 技能 | 原触发词 | 新触发词 |
|------|---------|---------|
| **flow-trace** | `/trace` | `/trace`（不变，更常用） |
| **deep-trace** | `/trace` | `/deep-trace`（避免冲突） |

### 无需动作

| 技能 | 分析结果 |
|------|---------|
| find-skills | 搜索外部技能生态，非循环引用，保留 |

> 2026-05-30 裁剪：`fix-unused-imports`（仅处理 TS6133，`eslint --fix` 即可替代）、`cn-brief-summary`（已并入 `dev-completion-report` Part 1）、`daily-entropy-plan`（`entropy-cleanup` + `doc-sync` 的无人值守编排壳）、`bridge`（Bridge HTTP 轮询默认关闭，验收改走 `/验收` Playwright 直连）一并下线。

---

## 按目标选择

[工作流指南](./guide.skill.workflow.md) 说明不同任务的开始和结束条件。查询在取得证据后结束，代码修改按模块验证。需要正式验收时执行设计、编排、真人路径取证与归档，不用审查或人工清单替代。

## 维护指引

新增技能时遵循[技能头部规则](./rule.skill.header.md)，检查宿主发现、适用分发包与引用。涉及文档增名或改名时同步双索引。删除、合并或更名须有对应授权，按[删除检查清单](./guide.skill.removal-checklist.md) 核对入口、交叉引用、后端分发、前端、测试和文档。
