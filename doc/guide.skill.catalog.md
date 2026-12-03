# 技能百科全书 · 指南

> **版本**：v1.0 | **日期**：2026-07-17 | **状态**：已落地

**一句话**：核心技能索引：每个技能说清输入什么、输出什么、什么时候用。
**谁该读**：想知道该用哪个技能的人和 AI。
**读完能做什么**：按当前任务挑出对的技能；要全量清单去开发纪律总纲查。

---

> 完整的 Claude Code 技能索引。每个技能说明"输入什么、输出什么、什么时候用"。


## 技能总览（核心 32 个）

> 本表为核心常用技能摘录，**不是全量清单**——完整且权威的技能列表以根 `CLAUDE.md` 的「质量保障技能链」为准（本文件可能滞后）。

| # | 分类 | 技能名 | 触发词 | 一句话说明 |
|---|------|--------|--------|-----------|
| 1 | 更新 主流程 | skill-validation | `/validate` | 需求质量评估：8 种气味检测 + 雷同排查 + 七维度评分 |
| 2 | 更新 主流程 | cds-plan | `/cds-plan` | 先列阶段、步骤和验收待办，执行时逐项打勾并更新问题和阻塞 |
| 3 | 更新 主流程 | risk-matrix | `/risk` | MECE 六维度风险矩阵（正确性/兼容/性能/安全/运维/体验） |
| 4 | 更新 主流程 | flow-trace | `/trace` | 端到端数据流路径图（大白话版 + 技术细节版） |
| 5 | 更新 主流程 | human-verify | `/verify` | 四角度模拟人工审查（魔鬼辩护/反向验证/边界/场景） |
| 6 | 更新 主流程 | scope-check | `/scope-check` | 分支边界审计：文件分类 + 越界检测 |
| 7 | 更新 主流程 | cds-deploy-pipeline | `/cds-deploy` | CDS 灰度部署 + 就绪等待 + 冒烟测试全链路 |
| 8 | 更新 主流程 | smoke-test | `/smoke` | 扫描 Controller 生成链式 curl 冒烟脚本 |
| 9 | 更新 主流程 | preview-url | `/preview` | 分支名 → 预览地址（`分支名.miduo.org`） |
| 10 | 更新 主流程 | task-handoff-checklist | `/handoff` | 8 维度交接清单（导航/文档/规则/测试/风险等） |
| 11 | 更新 主流程 | weekly-update-summary | `/weekly` | git + 日报 + 验收 + 缺陷/发布 四源 → 业务向周报（中文） |
| 12 | 运维 辅助 | conflict-resolution | `/resolve` | 合并 main 到当前分支，AI 解决冲突 |
| 13 | 运维 辅助 | doc-writer | `/doc` | `doc/` 目录命名 + 表头格式守护，6 种标准模板 |
| 14 | 运维 辅助 | doc-sync | `/doc-sync` | 扫描 `doc/` 自动对齐 index.yml 和目录文档 |
| 15 | 运维 辅助 | code-hygiene | `/hygiene` | 10 维度技术债检测（死代码/垫片/残留/冗余等） |
| 16 | 运维 辅助 | deep-trace | `/deep-trace` | 跨层接缝验证（C#→JSON→Rust→React 字段/类型/序列化） |
| 17 | 运维 辅助 | llm-visibility | `/visibility` | LLM 调用点合规扫描（禁止空白等待原则） |
| 18 | 运维 辅助 | create-skill-file | `/create-skill` | 生成 SKILL.md 文件 + 质量评分 |
| 19 | 运维 辅助 | cds-project-scan | `/cds-scan` | 检测技术栈 → 生成 CDS docker-compose YAML |
| 20 | 运维 辅助 | theme-transition | `/theme-transition` | 添加 View Transition API 圆形水波纹主题切换动效 |
| 21 | 运维 辅助 | agent-guide | `/help` | Agent 开发新手引导（阶段跟踪 + 技能推荐） |
| 22 |  专项修复 | map-design | `/map-design` | MAP 后台页面的唯一设计标准：选骨架、用共用件、自动测量，也给 cds-design 出稿用 |
| 23 |  专项修复 | add-agent-permission | `加权限` | 新增权限：自动同步后端枚举 + 前端类型 + 角色分配 |
| 24 |  专项修复 | add-image-gen-model | `添加生图模型` | 注册新图片生成模型到后端 Config + 前端 Adapter |
| 25 |  专项修复 | update-model-size | `更新模型尺寸` | 对比官方 API 文档更新模型尺寸配置 |
| 26 |  专项修复 | release-version | `/release` | 自动检测版本 + 分析变更 + 执行 patch/minor/major 发版 |
| 27 |  专项修复 | ai-defect-resolve | `修复缺陷` | 通过缺陷链接自动化：列清单→评论→修复→验收 |
| 28 |  专项修复 | remotion-scene-codegen | `优化场景` | Remotion API 上下文 + 视频场景代码生成 |
| 29 | 文档 文档写作 | ui-ux-pro-max | — | 67 风格 + 96 配色 + 57 字体搭配设计系统 |
| 30 |  元技能 | find-skills | `找技能` | 搜索并推荐可安装的第三方技能 |
| 31 |  元技能 | api-debug | — | 查询真实 API 数据辅助调试 |
| 32 |  元技能 | dev-setup | `装环境` | 自动检测并安装 SDK + 执行 API 测试 |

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
| add-image-gen-model vs update-model-size | 互补关系：一个新增模型，一个更新配置，保留两个 |
| find-skills | 搜索外部技能生态，非循环引用，保留 |

> 2026-05-30 裁剪：`fix-unused-imports`（仅处理 TS6133，`eslint --fix` 即可替代）、`cn-brief-summary`（已并入 `dev-completion-report` Part 1）、`daily-entropy-plan`（`entropy-cleanup` + `doc-sync` 的无人值守编排壳）、`bridge`（Bridge HTTP 轮询默认关闭，验收改走 `/验收` Playwright 直连）一并下线。

---

## 主流程调用链路

```
需求阶段          方案阶段          实现阶段          验证阶段            交付阶段
   │                │                │                │                  │
   ▼                ▼                ▼                ▼                  ▼
/validate  →  /cds-plan  →    编写代码    →   /verify       →   /preview
   │          /risk              │           /scope-check       /handoff
   │          /trace             │           /cds-deploy        /weekly
   │                             │           /smoke
   │                             │
   │                          可选辅助
   │                       /doc /hygiene
   │                    /visibility /resolve
   │                    /deep-trace
```

### 典型调用序列

**完整功能开发**：
```
/validate → /cds-plan → (用户确认) → 编码 → /verify → /scope-check → /cds-deploy → /smoke → /preview → /handoff
```

**快速修复**：
```
编码 → /verify → /cds-deploy → /smoke
```

**周末收尾**：
```
/weekly → (自动触发 /doc-sync)
```

**重构/迁移**：
```
编码 → /deep-trace → /hygiene → /verify → /scope-check
```

---

## 维护指引

### 新增技能后

1. 在本文件「技能总览」表中添加一行
2. 在 `CLAUDE.md` 质量保障技能链的对应分类表中添加一行
3. 如果是主流程技能，更新流程链的 ASCII 图和典型调用序列
4. 运行 `/doc-sync` 同步文档索引

### 删除/合并技能后

1. 从本文件和 `CLAUDE.md` 中删除对应行
2. 检查 `CLAUDE.md` 使用指引中是否引用了被删技能
3. 检查其他技能的 SKILL.md 中是否交叉引用了被删技能
4. 运行 `/doc-sync` 同步文档索引
