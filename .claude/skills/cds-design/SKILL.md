---
name: cds-design
description: CDS 设计（精准技能）。用户说「/cds-design」、「发布框架」、「帮我设计一个页面」、「为 xx 提出设计」、「改/修复 xx 页面的设计」或「出一版新设计」时使用。交付物是发布到 CDS 的私有稿件和稿件地址，实现交接使用 cds-build。
---

# CDS 设计（`/cds-design`）

涉及设计记录的提议、交图、复验和接手时，先查 [结构化记录](../cds/reference/design-record.md)。沿用同一工作区身份，用 `design records` 核对服务端回执，按当前角色提交事实。对可验收的提议或回复用 itemIds 指定本目标下实际涉及的检查项，按话题回读 trace 中的责任角色和结果。已有讨论由设计方用 source 引用原话，未关联时不推断已纳入。


> `/cds` 是范围技能：按 CDS 左侧菜单把一句话分到各个技能。设计相关的话都交到这里，本技能就是设计流程本身，不再跳转。
> 详细规则在核心技能的 `cds/reference/design-loop.md`（设计闭环）和 `cds/reference/design-intake.md`（接入与出稿）。两个技能装在同一个技能目录下。

## 一、先做两件事（每次都做）

1. **技能是最新的**：`node <技能根>/cds/scripts/skill-fresh.mjs`。用户说「获取最新代码」时也要跑：拉代码不会更新已经加载的技能。
   - 退出码 1 表示过期：按返回的新版路径加载文件。有归档地址时，按接入说明下载并核对摘要，在当前工作区更新后复用已有授权自检。
   - 通过「接入 CDS」安装的技能不在 git 里时，它对照 CDS 上的技能包版本。
   - 仓库里的 CLI 比线上 CDS 旧时也会报出来（设计发布自检会拒绝）：先改用仓库里更新的技能（main 或技能 PR 分支，用 `git archive` 取到仓库外的临时目录，不改当前分支）；需要更新技能包时，使用当前 CDS 接入说明提供的公开归档。
2. **核对工作区的设计发布授权**。运行 `cdscli --workspace-credential setup-check --host <CDS 地址> --project <项目 ID> --design-access publish`。
   - 自检通过后复用同一工作区授权。每次用项目凭据执行设计读取、同稿发布、反馈或框架命令时，把 `--workspace-credential` 放在子命令前。MCP 已核对绑定同一项目凭据时可复用。
   - 已有设计授权仅来自进程环境时，用默认 CLI 自检，通过后在同一环境继续使用该凭据。
   - 缺少权限时按 [设计接入](../cds/reference/design-intake.md#开工前) 在同一工作区申请。已有原申请时，用原接入命令继续领取。已有可用的普通项目绑定时，在独立工作区接入设计。
   - 用脱敏回执核对项目、角色和凭据编号。CDS 地址以接入页面为准。

3. **读目标系统自己的设计标准**。仓库里有对应的设计技能时先加载它，例如 MAP 后台页面用 [`map-design`](../map-design/SKILL.md)。没有时读该系统采用的框架：`cdscli --workspace-credential framework show <框架编号>`。出稿用这套标准的骨架和共用件，不另起风格。

## 二、硬规则：这一轮的结果是 CDS 稿件地址

- 用户说设计（不管怎么说），结果必须是发布到 CDS 的私有稿件，并把稿件地址交给用户。发布之前不改正式代码；样张和本地 HTML 只是出稿过程。
- **使用者只做三件事**：说目标，在能玩的样张里挑一次（有重大视觉时），最后点头。其余的错由程序和你自己在给他看之前发现。
- **应用框架是硬性条件**（门禁 G-10）：用 `prototype-build.mjs --dir design/<目录> --checkout <正式仓库检出>` 在正式代码上构建，页面挂在正式的 AppShell 里，不手写 HTML，不抄令牌。前端和起步页面由 `cdscli design scaffold` 按框架写好；改动的正式文件放 `src/overrides/` 并在 `prototype.json` 登记。`spec/rules.md` 的每条框架规则都要有通过的自检项。
- **全能力独立画面展开是硬性规定**：稿件承诺或与用户对齐的每一项独立视图、关键弹窗、抽屉与视口状态（如新建/导入窗、编辑器窗、选型拍板窗、检查器态、只读嵌入态、375 窄屏态等），必须在 `design.json` 的 `screens[]` 与 `demo[]` 中展开为可由 URL 或 `entryActions` 直达的独立画面，确保审阅者在右侧画面栏与缩略图一眼看全全部交付范围，严禁只登记少数基础页而把其余界面藏在二次点击后。
- **七种验收方式与逐项检查默认开启（默认即开启，例外才申明）**：所有客观验收稿件默认启用分方式逐项检查工作台（`冒烟 / 对照图 / 视觉 / 流程 / 历史易错 / 人工 / MECE 覆盖` 自动按 `acceptancePlan`、全部画面、主题、交互场景与风险生成检查项），无需在 `design.json` 额外手写 `ways` 申明；仅在某一方式确不适用或本轮暂停时，通过 `acceptancePlan.<方式>.applicable = false` / `enabled = false` 或 `waysOff` 写明理由。

## 发布框架

1. 回读接入清单，确认项目中的框架编号和最新版。首发的 `expectedVersion` 为 0，续版沿用原框架编号。
2. 用现有设计发布授权调用 `cdscli --workspace-credential framework publish` 或 MCP `cds_design_framework_publish`。回读框架版本、材料和来源。
3. 试用时在稿件中指定框架版本。项目默认版本按[框架采用流程](../cds/reference/design-intake.md#发布框架)切换。

## 三、设计（设计方）

按 `cds/reference/design-loop.md` 第一到第五节做，顺序固定：

1. **找到稿件**：读设计接入清单，按 `designKey`（`<模块>/<稿件>`）匹配。匹配到就同稿续版，没有就新建（`cdscli design scaffold`）。
2. **从 CDS 读上下文**：未关闭的评论、实施反馈、验收结果、实施基线。续版先读原稿「记录 → 反馈和资料」，包括已结案的业务变更。将已确认的实施行为沿用到原型和验收项，交付说明引用原反馈编号。需要改动已确认的行为时，先在原线程澄清并记录结论。
   - 续版动手前先对齐：`node <技能根>/cds/scripts/design/release.mjs sync --workspace-credential --dir design/<目录>`。别人（包括实现方）在你之前发过版本时，它从 CDS 取回缺的版本并登记；加 `--merge` 合并进你手上的稿子。不跳号，不覆盖别人的版本。
3. **出稿**：按 [设计闭环](../cds/reference/design-loop.md#三出稿) 先分大小。小改直接改；大改先定下五件事，重大视觉给 2 到 4 套能玩的样张挑一次，再打通一条最短的真实路径，走通了才铺开。`design.json` 将全部已对齐视图与弹窗展开进 `screens` 和 `demo`，写齐目标、验收项、交互交接场景 `handoff`、演示数据和 `modelOutputs`；验收计划按接入清单的 `acceptancePolicy` 填好后，七种验收方式与检查项默认全量开启，无需重复申明 `ways`。
4. **门禁**：`node <技能根>/cds/scripts/design/release.mjs check --workspace-credential --dir design/<目录> --checkout <检出>`。一条命令查完画面的各种状态和机器、交接场景、真实模型和全部规则，并生成 `交接清单.md`。被驳回就按编号改完重跑，**没过之前不请用户看**。
5. **私有发布**：`cdscli --workspace-credential design publish --private`，回读核对版本和来源提交。
6. **登记**：`release.mjs register --workspace-credential --dir design/<目录> --commit <来源提交>`。用自检通过的主机和项目核对稿件地址。使用已通过默认 CLI 自检的环境授权时，在同一环境省略该标志。
7. **程序交接检查**：`register` 会等 CDS 跑完。机器忙时 CDS 自己排队重试，不用点；同一步连着失败两次才是稿件的问题，在同稿修正。
8. **交接**：在实施反馈线程回复，指向 `交接清单.md`，请实现方按验收项编号逐条回复。交接只走 CDS，不让用户转述。

## 四、交给实现方

在稿件「交付」右上角复制实现提示词，交给实现智能体。实现方使用 [`cds-build`](../cds-build/SKILL.md) 回读固定目标并接手，实施反馈和验收记录留在原稿。

## 无人值守：用户不传话

用户说「你们自己去取」「定时去拿」「睡一觉起来做完」时，按 [无人值守接棒](../cds/reference/design-intake.md#无人值守接棒) 循环：

1. `node <技能根>/cds/scripts/design/watch.mjs check --design <稿件> --side design --feedback <实施线程>`。
2. `act`：`claim --expect <预计时长>`，按这一手的内容做（独立复验、改稿续版、回复），每完成一步 `beat`；回复的最后一行写下一手；`release --next <下一手>`。
3. `wait`、`busy`：20–30 分钟后再查。`human`、`stop`：写摘要给用户，停止循环。

续版照常走门禁、发布、交接检查和登记，只是不等用户转述。

## 五、告诉用户（最多五行）

1. 稿件地址；
2. 版本和门禁结果，有意留下的和还没用真实模型跑过的，直接说；
3. 这一版解决了什么（来自目标）；
4. 交接清单是否已在 CDS 上交给实现方；
5. 仍需用户决定的事项。已具备项目实施权限且用户明确要换版时，沿用现有凭据完成「改为实施」并回读结果。
