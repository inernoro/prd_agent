---
name: cds-design
description: "用于 /cds-design、项目设计草稿（亦可直接用指向性快捷技能 /cds-demo、/cds-draft、/cds-draw、「画一下」）、交互 Demo、前端方案探索、CDS 私有设计稿、同稿续版、框架发布、首次采用与系统默认绑定。优先用设计草稿 BRD-* 做探索（无需发布权限，已有权限可复用，只有初始实例 Key 时可申请单份草稿，同仓联合项目共享一份存储；同一对话或主题只用一份草稿，通过新增「纸张」承载多轮演进），锁定实施与验收基线时使用需 design-publish 权限的 DSN-*。只收稿件链接时先只读核实，实施交给 cds-build。"
---

# CDS 设计（`/cds-design`）

仅查询、仅本地或只读任务不创建或发布画板。普通代码修复不自动扩大为设计委托。涉及对外分享、团队共享或转换为正式稿件时核对实际委托与发布权限。

只收到 CDS 的 `/design?project=…&design=DSN-…` 稿件链接时，从仓库根目录运行 `node <技能根>/cds/scripts/design/resume.mjs '<完整稿件链接>'`。先读服务端的角色、目标、最近反馈与证据，说明下一步由谁做。链接本身只授权读取。读不到就报告缺口，历史文件不能当成当前交接。

接入自检和清单的 `actor.kind` 标明身份，`permissions` 说明可用能力。同项目可共享发布权限。接手前用 `design control <稿件编号>` 或 MCP `cds_design_read` 的 `control` 视图核对本次指派。角色不符时沿用原授权，只读核对原反馈和下一步。

涉及设计记录的提议、交图、复验和接手时，先查 [结构化记录](../cds/reference/design-record.md)。沿用同一工作区身份，用 `design records` 核对服务端回执，按当前角色提交事实。对可验收的提议或回复用 itemIds 指定本目标下实际涉及的检查项，按话题回读 trace 中的责任角色和结果。已有讨论由设计方用 source 引用原话，未关联时不推断已纳入。


> `/cds` 是范围技能：按 CDS 左侧菜单把一句话分到各个技能。设计相关的话都交到这里，本技能就是设计流程本身，不再跳转。
> 详细规则在核心技能的 `cds/reference/design-loop.md`（设计闭环）和 `cds/reference/design-intake.md`（接入与出稿）。两个技能装在同一个技能目录下。

### 接续已有设计
单链接回执会附[设计延续档案](../cds/reference/design-intake.md#设计延续档案)。先说明自己是谁、当前由谁处理、查看哪一版和接下来做什么。按画面读原规则、框架、实现方交付和同页决策。保留同事刚更新的可用交互和已选方案，已否决或存在缺陷的样式不可当作模板。遇到待合并意见，先在原讨论核对同一区域的来源、原因和保留范围，再在原稿续版。交付时写明保留、修改、放弃的内容和理由，附同条件前后证据，留给下一位设计者。链接没有授权写入。

接手主稿或专项稿时，检查 control 的 `continuation.relations`，按[主稿和专项稿](../cds/reference/design-intake.md#主稿和专项稿)核对双方最新同页改动、框架和各自目标。只接正式指派给自己的任务，保留对方更新，不跨稿复制签收或替换基线。

## 零、先选对轨道：设计草稿优先（无需发布权限 · 单草稿多纸张） vs 正式设计稿（需申权 · 客观验收）

| **轨道** | **适用场景** | **权限要求** | **归属与纸张存取规则** | **交付方式** |
| --- | --- | --- | --- | --- |
| **已有页面改版 · 1:1 前后对照草稿（`BRD-*` 具名纸张，详见 [视觉对照方法论](../cds/reference/visual-contrast-workflow.md)）** | 凡对 **线上或本地已有页面做体验升级、去横线降噪、控件统一、防回归改版**，一律先读真实页面并产出严格 `N 行 x 2 列` 左现状 Before / 右改造后 After 同壳对照纸张（右上角内置「隐去红/绿标」与「切换深浅主题」双开关，支持演示模式键盘原地翻页），经智能体自审与人类拍板后再动业务源码 | **免申请 `design-publish` 权限**（同普通草稿，项目成员共享） | 复用同对话唯一 `BRD-*` 草稿，用 `sheet-create` 新建业务命名纸张（如 `框架详情·注意力收敛对照`），`--layout compare-2` 自动排布双列矩阵；**拍板前不动正式源码** | `cdscli design draft validate --strict` -> `sheet-create --layout compare-2` -> `put-frame --order <N>` -> 浏览器自审通过后交付直达链接 + 三条审阅 Tips |
| **设计草稿（`草稿` / `BRD-*`，类 Figma Pages 多纸张 2D 画布，前端与 Demo 默认首选；可直接用指向性技能 [`/cds-demo`](../cds-demo/SKILL.md) 或别名 `/cds-draft`、`/cds-draw`、「画一下」触发）** | 凡与 **Demo 演示、前端新页面/组件探索、多方案对比（如基准 + 2–4 个方向）、视觉样张预演** 有关的任务（**即使用户完全没提「草稿」二字**），**一律优先做设计草稿** | **免申请 `design-publish` 权限** —— 默认使用 CDS 项目权限：拥有该项目（或同仓联合项目）权限的成员与项目凭据（`cdsp_`）均共享查看与编辑；同仓联合项目共用同一草稿池、仅占一份存储槽位 | **单对话单草稿 + 多张「纸张」（去掉旧版本机制）**：(1) **同一对话或同一功能主题只允许使用一份草稿**（传入稳定 `topicKey` / `--topic` 自动复用）；(2) 草稿内每张「纸张」（Sheet）就是一块独立 2D 草稿画布（最多 24 张纸 × 每张 40 帧），同屏小改复用原 `code` 原地覆盖，新一轮多屏改版或新探索方向必须调用 `cds_draft_sheet_create` / `sheet-create` **在同一份草稿内新增纸张**，**严禁另建第二份 `BRD-*` 草稿，也严禁把新旧两轮画面混堆在同一张纸上**；(3) 严禁擅自新增 `group` 文件夹；(4) 用 `order`（1, 2, 3...）规定顺序，桌面 `1280x800` / 移动 `9:16`（`390x844`）成组排列 | CLI：`cdscli design draft frameworks` → `template --framework <FW-ID> --out ...` → `validate --file ... --strict` → `create --topic <主题> --layout grid --empty` + `put-frame --order <N>`（新一轮新增纸张用 `sheet-create`，改标题用 `update`，删多余框用 `delete-frame`，合并重复草稿用 `merge`）；MCP：`cds_framework_list` → `cds_framework_get_template` → `cds_framework_validate` → `cds_draft_create` / `cds_draft_update` / `cds_draft_delete` / `cds_draft_merge` / `cds_draft_sheet_create` / `cds_draft_sheet_update` / `cds_draft_sheet_delete` / `cds_draft_put_frame` / `cds_draft_replace_frames` / `cds_draft_delete_frame` |
| **正式设计稿（`设计稿` / `DSN-*`，基线与验收专用）** | 仅用于**大型新模块 / 跨多页正式交付**（方案拍板后需锁定实施基线、生成正式 `交接清单.md` 并走 15 道门禁与 7 种客观验收闭环）。**中小规模已有页面改版 / 去横线样式优化**：拍板草稿并冻结源锚点（`sourceAnchor`）后直接改业务源码 + 实景卷帘对照，不再绕道建一次性 `DSN-*` 壳层二翻 | **必须具备 `design-publish` 权限**（缺权限时先发起 `design-publish` 审批） | 纳入项目共享《设计》主页、模块文件夹、版本记录与评审流转；若从草稿转入，须在 `src/overrides/` 按可复用正式 React 组件架构编写，并通过 **G-15 源草稿保真门禁** | `prototype-build.mjs` + `fidelity.mjs` + `release.mjs check` + `cdscli design publish --private` + `release.mjs register` |

多人接力或阶段迭代时先按[同一画框的续改流程](../cds/reference/design-loop.md#多人续改同一画框)读原草稿与纸张目录（`cdscli design draft sheets <BRD-XXXX>` 或 `show <BRD-XXXX> --sheet <sheetId>`）。单屏更新带上 `--expected-revision` 并复用原 `code`；新一轮改版用 `sheet-create` / `cds_draft_sheet_create` 在原草稿内新增一张纸张，**严禁同一主题新建两份草稿，严禁把新旧两轮画框并排堆叠在同一张纸，严禁重排用户已手工摆好的坐标，严禁智能体擅自创建新文件夹。**

## 一、先做两件事（每次都做）

1. **技能是最新的**：`node <技能根>/cds/scripts/skill-fresh.mjs`。用户说「获取最新代码」时也要跑：拉代码不会更新已经加载的技能。
   - 已接入项目自动检查升级。返回 `updated: true` 时重读本次所需技能，再复用已有授权自检。只读或禁止写入时全程设置 `CDSCLI_NO_AUTO_UPDATE=1`。旧版提示过期时按[首次自动升级](../cds/reference/drop-in.md#首次自动升级)处理，遇到本地改动或权限变化停止覆盖。
   - 通过「接入 CDS」安装的技能不在 git 里时，它对照 CDS 上的技能包版本。
   - 仓库里的 CLI 比线上 CDS 旧时也会报出来（设计发布自检会拒绝）：先改用仓库里更新的技能（main 或技能 PR 分支，用 `git archive` 取到仓库外的临时目录，不改当前分支）；需要更新技能包时，使用当前 CDS 接入说明提供的公开归档。
2. **按轨道核对工作区授权**：
   - **仅提意见或回复**。先沿用已有授权。只有初始实例 Key 时按[临时反馈流程](../cds/reference/auth.md#按任务申请临时权限)用原稿编号和版本申请，获批后自动继续。仅反馈无需用户配置项目凭据或申请发布权限。
   - **只有初始实例 Key 时做草稿**。执行[单份草稿接入](../cds/reference/auth.md#单份草稿接入)。使用已核实的本地框架与规范，以业务标题、稳定主题和具体用途运行 `cdscli design draft create`。由 CLI 申请并等待，获批后续改原稿，回读确认后交付链接。不要以目录、MCP 或正式发布自检代替这份草稿的授权判断。仅日常查询时不发申请。
   - **做设计草稿（`BRD-*`，Demo / 前端方案探索首选，用户未提「草稿」亦默认走此轨道）**：**无需申请 `design-publish` 权限**，草稿权限默认随 CDS 项目走（同仓联合项目共享同一草稿池），同一对话或主题只用一份草稿并通过新增「纸张」迭代；直接复用当前工作区已有的项目级凭据运行 `cdscli design draft frameworks|template|validate|create|sheet-create|put-frame|update|delete|export`（详见 [设计闭环 §零](../cds/reference/design-loop.md#零demo-与前端探索按主题使用项目草稿)），或调用 MCP `/api/projects/<项目 ID>/design/boards-mcp`。
   - **发正式设计稿（`DSN-*`）或发布框架**：运行 `cdscli --workspace-credential setup-check --host <CDS 地址> --project <项目 ID> --design-access publish`。
     - 自检通过后复用同一工作区授权。每次用项目凭据执行设计读取、同稿发布、反馈或框架命令时，把 `--workspace-credential` 放在子命令前。MCP 已核对绑定同一项目凭据时可复用。
     - 已有设计授权仅来自进程环境时，用默认 CLI 自检，通过后在同一环境继续使用该凭据。
     - 缺少权限时按 [设计接入](../cds/reference/design-intake.md#开工前) 在同一工作区申请。已有原申请时，用原接入命令继续领取。已有可用的普通项目绑定时，在独立工作区接入设计。
     - 用脱敏回执核对项目、角色和凭据编号。CDS 地址以接入页面为准。

3. **读目标系统自己的设计标准**。仓库里有对应的设计技能时先加载它，例如 MAP 后台页面用 [`map-design`](../map-design/SKILL.md)。自由画板通过 MCP `cds_framework_get_template` 拉取权威框架模板（`FW-CDS-UI` / `FW-MAP-ADMIN` / `FW-LLMGW` / `FW-FIELD-MOBILE`），并用 `cds_framework_validate` 自检通过；正式稿件也可运行 `cdscli --workspace-credential framework show <框架编号>`。严禁手捏虚假企业品牌图标或另起一套风格。

## 二、硬规则：按阶段交付项目设计草稿地址或正式 CDS 稿件地址

- **Demo 与前端探索优先交设计草稿地址（免申请权限 · 单草稿多纸张）**：只要任务属于前端方案探索、交互 Demo、多方向视觉选型，直接创建或按主题复用唯一一份项目设计草稿（多轮改版在同草稿内新增「纸张」），交付 `/design?project=<项目>&board=BRD-XXXX` 地址（或 Present 演示深链）供用户直观审阅；方向选定或用户明确要求出正式验收稿时，再一键「转需求」或发布正式私有稿件（`DSN-*`）。发布/拍板之前不改正式产品代码。
- **使用者只做三件事**：说目标，在能玩的样张里挑一次（有重大视觉时），最后点头。其余的错由程序和你自己在给他看之前发现。
- **应用框架是硬性条件**（门禁 G-10）：用 `prototype-build.mjs --dir design/<目录> --checkout <正式仓库检出>` 在正式代码上构建，页面挂在正式的 AppShell 里，不手写 HTML，不抄令牌。前端和起步页面由 `cdscli design scaffold` 按框架写好；改动的正式文件放 `src/overrides/` 并在 `prototype.json` 登记。`spec/rules.md` 的每条框架规则都要有通过的自检项。
- **全能力独立画面展开是硬性规定**：稿件承诺或与用户对齐的每一项独立视图、关键弹窗、抽屉与视口状态（如新建/导入窗、编辑器窗、选型拍板窗、检查器态、只读嵌入态、375 窄屏态等），必须在 `design.json` 的 `screens[]` 与 `demo[]` 中展开为可由 URL 或 `entryActions` 直达的独立画面，确保审阅者在右侧画面栏与缩略图一眼看全全部交付范围，严禁只登记少数基础页而把其余界面藏在二次点击后。
- **七种验收方式与逐项检查默认开启（默认即开启，例外才申明）**：所有客观验收稿件默认启用分方式逐项检查工作台（`冒烟 / 对照图 / 视觉 / 流程 / 历史易错 / 人工 / MECE 覆盖` 自动按 `acceptancePlan`、全部画面、主题、交互场景与风险生成检查项），无需在 `design.json` 额外手写 `ways` 申明；仅在某一方式确不适用或本轮暂停时，通过 `acceptancePlan.<方式>.applicable = false` / `enabled = false` 或 `waysOff` 写明理由。
- **源锚点保真门禁（G-15）与双轨防漂移纪律**：
  - 草稿画框拍板转为正式需求（`promote-requirement`）瞬间，CDS 自动冻结不可篡改的 `sourceAnchor`（含结构骨架、导航入口、标题/按钮文案、配色主题、无横线边框密度及无暗色遮罩层指纹）；若直接基于多屏草稿出正式稿 `DSN-*`，须在 `design.json` 声明 `sourceBoard` 与多屏映射 `sourceFrames: [{ screenId, frameCode }]`（覆盖纸张里的全部画面，禁止只对照 1 屏）；
  - 凡关联源草稿的 `DSN-*` 发布前必须运行 `node <技能根>/cds/scripts/design/fidelity.mjs --dir design/<目录> --board <BRD-ID> --render`（或由 `release.mjs check` 自动执行）生成 `checks/fidelity.json`：对 React/Vite 单文件 SPA 自动启动 Chromium 真机双渲染源草稿与正式稿每一屏，核验导航项完整性、禁止擅加全屏暗色遮罩层挡表、配色/无横线密度及同视口像素视觉相似度，要求综合与每一屏均达标（>= 80%）且零未声明高危偏离；合理调整（如安全脱敏身份）必须白纸黑字写入 `tools/fidelity-deviations.json`（写清「改了什么」与「原因」，禁止写「整体微调」「全页重写」敷衍放过）；
  - 审阅者在正式稿「验收」页顶部可直接用 **「与源草稿对账」逐屏切换 + 卷帘拉杆 / 半透明叠影 / 并排** 3 秒验明还原度，在逐画面视觉验收弹窗也可使用同款卷帘拉杆对照真实实现。

## 发布框架

**首次接入、每次规范更新以及任意 UI 改版沉淀出跨页规律后，都执行[发布与采用核对](../cds/reference/design-intake.md#发布框架)。** 适用于所有项目。仓库规范变更、CDS 发布和项目采用分别记录。凡通过对照草稿拍板落地的新通用界面规律（如无横线层次、同排控件统一、注意力保护、深色与窄屏规范），在合入主干后同步更新 `.design/` 并发布新版框架，确保团队成员与后续智能体自动继承最新基准。

1. 读 `design intake`，核对项目、框架编号、已采用版 `adoptedVersion` 和最新发布版 `latestVersion`。首发用稳定编号和 `expectedVersion=0`，续版沿用原编号和刚读到的最新版本。已发布同一材料时直接交接原版。
2. 对比已采用版，写清新增、调整、移除和对使用者的影响。仅在授权范围内用 `cdscli --workspace-credential framework publish --note` 或 MCP `cds_design_framework_publish` 的 `note` 发布，按固定版回读材料、来源提交及项目。
3. 交付 `adoptionUrl` 前，按[系统默认框架](../cds/reference/design-intake.md#系统默认框架)运行 `design intake --check-default <系统编号> <框架编号>`。首次采用且该系统未绑定时，把是否一起设为默认、对新旧稿的影响、变更摘要和链接放在同一条消息里。已有默认不覆盖，模块单独设置优先。
4. 引导有审批权限的项目成员在「采用与绑定」点击「确认采用 vN」。不得代点或借用成员身份。待确认时可指定 `frameworkVersion` 试用。回读同项目、同框架的 `adoptedVersion` 匹配后，才按用户对该系统的明确授权设置默认。只确认采用不改绑定。
5. 再读接入清单，分别交代项目采用版、系统默认、目标模块的新稿使用版本和固定链接。旧稿保留绑定。接手方出稿前重新核对。未经授权不代发消息。

## 三、设计（设计方）

按 `cds/reference/design-loop.md` 第一到第五节做，顺序固定：

1. **找到稿件**：读设计接入清单，按 `designKey`（`<模块>/<稿件>`）匹配。匹配到就同稿续版，没有就新建（`cdscli design scaffold`）。
2. **从 CDS 读上下文**：未关闭的评论、实施反馈、验收结果、实施基线。续版先读原稿「记录 → 反馈和资料」，包括已结案的业务变更。将已确认的实施行为沿用到原型和验收项，交付说明引用原反馈编号。需要改动已确认的行为时，先在原线程澄清并记录结论。
   - 续版前和提交前都用 `node <技能根>/cds/scripts/design/release.mjs sync --workspace-credential --dir design/<目录>` 预览差异。发现新版本或缺本地历史时，从私有交付核对并恢复快照。按已有授权在独立工作区保存本地提交，再对同一命令加 `--merge` 合入并登记。[同页协作](../cds/reference/design-loop.md#同页协作)要求同时保留其他人已交付的行为和本次变化。
3. **出稿**：按 [设计闭环](../cds/reference/design-loop.md#三出稿) 先分大小。小改直接改；大改先定下五件事，重大视觉给 2 到 4 套能玩的样张挑一次，再打通一条最短的真实路径，走通了才铺开。`design.json` 将全部已对齐视图与弹窗展开进 `screens` 和 `demo`，写齐目标、验收项、交互交接场景 `handoff`、演示数据和 `modelOutputs`；验收计划按接入清单的 `acceptancePolicy` 填好后，七种验收方式与检查项默认全量开启，无需重复申明 `ways`。
4. **门禁**：`node <技能根>/cds/scripts/design/release.mjs check --workspace-credential --dir design/<目录> --checkout <检出>`。一条命令查完画面的各种状态和机器、交接场景、真实模型和全部规则，并生成 `交接清单.md`。被驳回就按编号改完重跑，**没过之前不请用户看**。
5. **私有发布**：`cdscli --workspace-credential design publish --private`，回读核对版本和来源提交。
6. **登记**：`release.mjs register --workspace-credential --dir design/<目录> --commit <来源提交>`。用自检通过的主机和项目核对稿件地址。使用已通过默认 CLI 自检的环境授权时，在同一环境省略该标志。
7. **程序交接检查**：`register` 会等 CDS 跑完。机器忙时 CDS 自己排队重试，不用点；同一步连着失败两次才是稿件的问题，在同稿修正。
8. **交接**：在实施反馈线程回复，指向 `交接清单.md`，请实现方按验收项编号逐条回复。交接只走 CDS，不让用户转述。

## 四、交给实现方

设计负责人先读上轮的实施修正，保留已验证的业务行为和现行导航。完成交接检查并核对目标后，直接在原线程以控制权交给实现智能体。没有执行器时可在稿件「交付」右上角复制实现提示词。实现方使用 [`cds-build`](../cds-build/SKILL.md) 回读固定目标并接手，实施反馈和验收记录留在原稿。

## 无人值守：用户不传话

用户说「你们自己去取」「定时去拿」「睡一觉起来做完」时，按 [无人值守接棒](../cds/reference/design-intake.md#无人值守接棒) 循环：

已正式指派时，按[从稿件链接接续](../cds/reference/design-intake.md#从稿件链接接续)执行 `watch.mjs pickup --side design`，在原反馈写明本轮结果后用 `watch.mjs pass --side design` 交回并核对接收状态。等待中的会话继续监听，未收到时不报开工。老稿件还没有控制权记录时先用 `watch.mjs check` 核对意图与身份。只有项目负责人专属的决策或签收才进入用户待办。

续版照常走门禁、发布、交接检查和登记，只是不等用户转述。

## 五、告诉用户（最多五行）

1. 稿件地址；
2. 版本和门禁结果，有意留下的和还没用真实模型跑过的，直接说；
3. 这一版解决了什么（来自目标）；
4. 交接清单是否已在 CDS 上交给实现方；
5. 仍需用户决定的事项。已具备项目实施权限且用户明确要换版时，沿用现有凭据完成「改为实施」并回读结果。
