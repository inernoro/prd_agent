---
paths:
  - "cds/src/services/engineering-planning*.ts"
  - "cds/src/routes/engineering-planning.ts"
  - "cds/src/shared/engineering-planning*.ts"
  - "cds/web/src/pages/engineering-planning/**"
  - "cds/web/src/pages/EngineeringPlanningPage.tsx"
  - "cds/mcp/src/planning-bridge.mjs"
  - ".claude/skills/cds/SKILL.md"
  - ".claude/skills/cds/cli/cdscli.py"
---

# 关键决策静默沉淀规范（多智能体通用）

**一句话**：对话中与人类拍板产品方向、视觉规范或长期取舍时，由智能体用日常中文静默写入 CDS 工程规划，不打断对话也不贴代码噪音。
**什么时候撞上**：在对话中敲定重要取舍、设定阶段里程碑、整理历史设计稿记录，或扩展 CDS 工程规划 CLI / MCP 接入时。

关键决策是**人与智能体在开发对话中自然拍板的结果**，而不是需要人类额外去面板里填表的负担。从本仓库（`AGENTS.md`）起，所有接入 CDS 工程规划的智能体（Claude Code、Codex、Antigravity、Cursor 等）遵循本规范。

## 1. 什么时候触发静默沉淀

仅当对话中出现以下 4 类明确拍板信号时触发，不制造日常噪音：

| 信号类型 | 判定标准 | 推荐分类 |
|---|---|---|
| 产品方向与体验取舍 | 敲定了功能行为、默认展示方式、信息架构或交互原则（例如“历史整理默认折叠且标明来源”） | `product`（默认） |
| 长期工程或接口约定 | 确定了跨模块契约、存储策略、安全边界或可复用机制，会影响后续多轮开发 | `tech` |
| 视觉与排版规范定案 | 明确了主题策略、组件层级或减字排版标准，并作为后续页面参照 | `visual` |
| 阶段里程碑设定与挂接 | 明确了阶段交付目标，或将当前开发分支归入某个里程碑 | 使用 `milestone create/bind` |

以下情况**不沉淀**：普通修 Bug、单行重构、格式整理、尚在讨论中未定案的备选想法、纯探索问答。

## 2. 人话铁律（4 层防线）

页面向产品、设计与工程团队公开回顾，因此**标题、摘要、原因、权衡、未采纳方案、原话摘录**必须使用日常中文，严禁贴入技术噪音：

1. **禁止代码与语法**：不写代码块、函数调用、类型签名、CSS 选择器或 SQL/JSON 片段。
2. **禁止路径与哈希**：不写源码文件路径、40 位或短 commit SHA、内部工单编号。
3. **禁止程序标识符**：不用驼峰或下划线变量名替代业务概念（写成“历史整理标记”，不要写成 `captureOrigin`）。
4. **工程线索折叠存放**：需要保留受影响模块、分支或链接时，统一放入 `--eng-scope`、`--branch`、`--url`（页面默认折叠在「工程依据」抽屉里）。

服务端 `decision.capture` 接口已启用 422 人话防线（`plain_language_required`）：若被拦截，按返回提示改写为日常中文后再重试，不要绕过或降级。

## 3. 静默执行方式（不打断对话）

在敲定关键决策后、向用户收尾汇报前，在后台直接调用 MCP 或 CLI 完成沉淀，无需向用户弹表单或停下来追问字段：

- **MCP 优先**（支持 `--planning` 桥接的智能体）：调用 `cds_planning_capture_decision`（以及里程碑 `cds_planning_milestone`）。
- **CLI 通用**（所有支持终端的智能体）：

```bash
python3 .claude/skills/cds/cli/cdscli.py decision capture \
  --title "一句话说清拍板结论" \
  --why "用日常中文解释为什么这么定" \
  --category product \
  --quote "用户当时拍板的关键原话（可选）" \
  --tradeoff "接受的代价或边界（可选）" \
  --rejected "没有采用的替代方案（可选）" \
  --eng-scope "受影响模块或页面（可选，页面默认折叠）" \
  --silent
```

CLI 会自动读取当前 Git 分支（主干归入 `main`，特性分支归入 `branch` 并在 PR 合并后自动晋升主线）、拍板人（`git user.name`）和当前智能体名称，并按分支与标题生成幂等 `requestId` 防止重复录入。加 `--silent` 时，若当前工作区未连网或未绑定 CDS，会安静跳过不阻塞主任务；若触发 422 人话校验则仍会明确报错要求改写。

收尾回复用户时，只需顺带用一句轻描淡写的话告知即可（例如：“已将该产品拍板静默沉淀到 CDS 决策时间线”）。

## 4. 历史整理与实时沉淀严格区分

整理既有设计稿（如 `DSN-*`）或历史文档中的决策时，**禁止伪装成今日实时新增**：

- 优先运行 `cdscli planning curate-design <DSN-ID>`，或传 `--origin curated`。
- 所有整理条目都会带上 `历史整理` 标识，在决策时间线首屏默认折叠，避免淹没团队正在推进的新决策。

## 5. 向其他智能体与项目推广路径

1. **本仓库立即生效**：通过根 `AGENTS.md §4` 引入本规则，Claude Code、Codex、Antigravity、Cursor 在读入仓库规范后自动遵守。
2. **跨项目自动分发**：CDS 在 `agent-setup-guide.ts` 与托管技能包 `skills/cds/SKILL.md` 中内建了同一段静默沉淀约定与 `decision capture` / `milestone` 命令；任意接入 CDS 的项目完成一次技能同步后，无需单独配置即可自动启用。
