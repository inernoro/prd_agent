---
name: cds-design
description: CDS 设计（精准技能）。用户说「/cds-design」、「发布框架」、「帮我设计一个页面」、「为 xx 提出设计」、「改/修复 xx 页面的设计」或「出一版新设计」时使用。交付物是发布到 CDS 的私有稿件和稿件地址，实现交接使用 cds-build。
---

# CDS 设计（`/cds-design`）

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

- 用户说设计（不管怎么说），结果必须是发布到 CDS 的私有稿件，并把稿件地址交给用户。
- 稿件发布之前不改正式代码。Artifact、本地 HTML 这些原型只是出稿过程，不能代替稿件。
- **应用框架是硬性条件，由门禁 G-10 判定**：
  - 原型用 `node <技能根>/cds/scripts/design/prototype-build.mjs --dir design/<目录> --checkout <正式仓库检出>` 在正式代码上构建：要演示的页面挂在正式的 AppShell 里，框架的壳、组件和令牌都来自正式代码；
  - 用哪个正式前端、哪套起步页面由框架决定，`cdscli design scaffold` 已按框架写好 `prototype.json`；
  - 改动的正式文件放在 `src/overrides/`，在 `prototype.json` 登记；改动副本和原文件的差异就是交给实现方的源码差异；
  - 不手写 HTML，不自己抄一份令牌；
  - `spec/rules.md` 里的每条框架规则（R-xx）都要有通过的自检项，不能登记为例外。
- 用户同时要求实现时，先发布稿件，再按这份稿件的 `交接清单.md` 实现（见第四节）。

## 发布框架

1. 回读接入清单，确认项目中的框架编号和最新版。首发的 `expectedVersion` 为 0，续版沿用原框架编号。
2. 用现有设计发布授权调用 `cdscli --workspace-credential framework publish` 或 MCP `cds_design_framework_publish`。回读框架版本、材料和来源。
3. 试用时在稿件中指定框架版本。项目默认版本按[框架采用流程](../cds/reference/design-intake.md#发布框架)切换。

## 三、设计（设计方）

按 `cds/reference/design-loop.md` 第一到第五节做，顺序固定：

1. **找到稿件**：读设计接入清单，按 `designKey`（`<模块>/<稿件>`）匹配。匹配到就同稿续版，没有就新建（`cdscli design scaffold`）。
2. **从 CDS 读上下文**：未关闭的评论、实施反馈、验收结果、实施基线。续版先读原稿「记录 → 反馈和资料」，包括已结案的业务变更。将已确认的实施行为沿用到原型和验收项，交付说明引用原反馈编号。需要改动已确认的行为时，先在原线程澄清并记录结论。
   - 续版动手前先对齐：`node <技能根>/cds/scripts/design/release.mjs sync --workspace-credential --dir design/<目录>`。别人（包括实现方）在你之前发过版本时，它从 CDS 取回缺的版本并登记；加 `--merge` 合并进你手上的稿子。不跳号，不覆盖别人的版本。
3. **出稿**：
   - 原型用 `prototype-build.mjs` 在正式代码上构建（见第二节），新稿件从 `cdscli design scaffold` 开始，它会生成 `prototype.json` 和入口；
   - `design.json` 写 `goals`（每个目标写「怎么算做到」和它的验收项）、验收项（带 `slots`）、画面清单（真实页面的 `impl` 地址）、演示数据（`demoData`）；
   - 从接入清单的 `acceptancePolicy` 读取方法和维度。填完 `acceptancePlan`、每条规则的 `dimension`，为没有规则的维度说明不适用理由。脚手架里的待定选项须根据稿件内容确认。
   - 源码差异要能在正式基线上直接编译。
4. **门禁**：`node <技能根>/cds/scripts/design/release.mjs check --workspace-credential --dir design/<目录>`。CDS 上已有更新的版本时会停下，先 `sync`。
   - 跑门禁 G-01 到 G-11，同时生成 `交接清单.md`；
   - G-11 回执给出缺项字段和规则编号。按业务依据补齐后重新预检，随后用同一稿件身份发布。
5. **私有发布**：`cdscli --workspace-credential design publish --private`，回读核对版本和来源提交。
6. **登记**：`release.mjs register --workspace-credential --dir design/<目录> --commit <来源提交>`。用自检通过的主机和项目核对稿件地址。使用已通过默认 CLI 自检的环境授权时，在同一环境省略该标志。
7. **程序交接检查**：`cdscli --workspace-credential design handoff <稿件编号> --version <版号>`。按接入清单的 `handoffCaseLimit` 编排场景。记录固定版本回执，平台中断时重跑本版缺项，稿件的入口或关键交互失败时在同稿修正。设计库封面由 CDS 从原型生成，交付包省略封面截图。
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
2. 版本和门禁结果；
3. 这一版解决了什么（来自目标）；
4. 交接清单是否已在 CDS 上交给实现方；
5. 仍需用户决定的事项。已具备项目实施权限且用户明确要换版时，沿用现有凭据完成「改为实施」并回读结果。
