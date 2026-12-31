---
name: cds-build
description: 实现 CDS 中获准的设计稿。用户说「/cds-build 帮我实现 DSN-xxx」、粘贴交付页复制的实施提示词，或用 /cds 要求按稿件实现时使用。按已锁定版本读取私有交付、完成代码和验收，并在 CDS 原处回填证据。
---

# 按 CDS 稿件实现

只收到 CDS 的 `/design?project=…&design=DSN-…` 稿件链接时，从仓库根目录运行 `node <技能根>/cds/scripts/design/resume.mjs '<完整稿件链接>'`。先读服务端的角色、目标、最近反馈与证据，说明下一步由谁做。链接本身只授权读取。读不到就报告缺口，历史文件不能当成当前交接。

接入自检和清单的 `actor.kind` 标明身份，`permissions` 说明可用能力。同项目可共享发布权限。接手前用 `design control <稿件编号>` 或 MCP `cds_design_read` 的 `control` 视图核对本次指派。角色不符时沿用原授权，只读核对原反馈和下一步。

涉及设计记录的提议、交图、复验和接手时，先查 [结构化记录](../cds/reference/design-record.md)。沿用同一工作区身份，用 `design records` 核对服务端回执，按当前角色提交事实。对可验收的提议或回复用 itemIds 指定本目标下实际涉及的检查项，按话题回读 trace 中的责任角色和结果。已有讨论由设计方用 source 引用原话，未关联时不推断已纳入。


接手先按[设计延续档案](../cds/reference/design-intake.md#设计延续档案)核对获准版本及受影响画面。保留现有系统导航、可用交互和其他人已交付的行为。改动实际业务时，把画面、区域、起点、原因、保留与替代关系、前后实拍和未解决项写回同稿原反馈的同页改动。设计方能在「记录」回看。发现并行修改先重读再合并，不用旧稿整体覆盖现状。

接手主稿或专项稿时，检查 control 的 `continuation.relations`，按[主稿和专项稿](../cds/reference/design-intake.md#主稿和专项稿)核对双方最新同页改动、框架和各自目标。只接正式指派给自己的任务，保留对方更新，不跨稿复制签收或替换基线。

## 1. 接入当前项目

- 从输入提取稿件编号和可选版本。稿件链接用于定位既有 CDS 实例、项目和固定版，编号或项目冲突时先核对。只有编号时使用当前仓库已绑定的 CDS 项目。
- 加载同一技能包的 `cds` 技能。直接从仓库加载时，核心说明在 `.claude/skills/cds`。根据稿件所属实例和项目打开 `<CDS 地址>/api/agent/setup.md?target=existing&project=<项目 ID>&skills=cds-build`。缺少技能或版本过旧时，按接入说明下载、校验完整归档并安装到当前工作区。
- 先按[项目接入](../cds/reference/project-lifecycle.md#项目接入)为本次目标做一次只读检查。工作区已有项目授权时带 `--workspace-credential`。仅当前进程有已验证的同站身份时，省略此选项自检，后续复用自检通过的来源。
- 只读交付资料用 `cdscli --workspace-credential setup-check --host <CDS 地址> --project <项目 ID> --skills cds-build --design-access read`。仅在明确委托接入且确实缺少只读能力时，才用 `cdscli --workspace-credential connect --host <CDS 地址> --project <项目 ID> --design-access read --agent <智能体名称>`。单独收到稿件链接不发起申请。
- 要回填实施反馈就直接按第三节检查反馈。要登记实施版本、切换目标或绑定画面就直接用 `cdscli --workspace-credential setup-check --host <CDS 地址> --project <项目 ID> --skills cds-build --design-access implementation`。同时需要内置取证时可加 `--capture-route /release-center`，路径取自实际画面。只有 `permissions.implementation` 明确为真才按智能体身份登记。无需依次申请读稿、反馈、发布。
- 主机绑定冲突时，用 `cdscli auth inspect --strict` 脱敏核对凭据来源、主机和项目。目标是另一台 CDS 时，保留原绑定，在目标仓库的独立工作区按该实例的说明继续。
- 当前工作区已有可用的普通项目绑定但缺少设计权限时，保留原绑定，在同一仓库的独立工作区自检并按需申请。
- 凭据已吊销时停止申请，请系统管理员在「项目列表 → 项目操作 → Agent Key → 已签发密钥」核对原项目的撤销记录。仍获授权的项目成员可在原稿同版「记录 → 反馈和资料」接续。
- 用 `cdscli --workspace-credential design intake --project <项目>` 或已确认绑定同一凭据的 MCP 查找精确 `designId`。后续命令沿用通过自检的凭据来源。下文示例以工作区绑定为例。

## 2. 固定实施目标

- 从接入清单读 `implementationTargetVersion`。历史实例尚无此字段时，从进行中的 `upgrade.targetVersion` 或现行 `baselineVersion` 读取。用户只给稿件编号时沿用当前目标，尚无目标时选最新版。用户指定版号并下达实施任务时采用指定版号，例如「/cds-build 帮我实现 DSN-xxx V16」。
- 尚无进行中的轮次时，核对该版交接检查。接入清单允许实施时，按 `design start-upgrade` 开始并回读目标。选择尚未设为基线的历史版时，先按设计接入说明填写理由和设置基线。
- 委托版本与进行中的实施目标不同时，先核对该版交接检查，再用现有项目凭据执行 `cdscli --workspace-credential design switch-upgrade <稿件> --version <目标版>`。选择历史版本时附 `--reason`。其他项目由有权评审人在交付页使用「改为实施」。回读切换回执、当前目标和旧验收记录，再推进实现。
- 用 `cds_design_read` 的 `view: "delivery"` 或 `cdscli --workspace-credential design delivery <稿件> --version <目标版>` 读交付索引、验收规则和实现画面。读包内原文时，使用 MCP 的 `view: "file"` 或给该 CLI 命令加 `--file <包内路径>`。从索引打开 `交接清单.md` 和需要的源码差异。
- 用 `view: "handoff"` 或 `cdscli --workspace-credential design handoff <稿件> --version <目标版>` 回读交接检查。检查失败、待运行或无法回读时，在原反馈记录缺失条件和处理人，等固定目标满足交接门禁后开始修改代码。使用历史稿时以 CDS 返回的该版交接状态为依据。
- 读取当前工程提交和 CDS 的已实现版本。用 `cds_design_read` 的 `view: "diff"` 或 `cdscli --workspace-credential design diff <稿件> --from <已实现版> --to <目标版>` 核对净变化。先用程序检查源码差异是否能直接应用。已签收且当前实现与目标一致时，回读原提交和验收回执即可。

## 3. 实现并回填

- 开始改页和交付前按[同页协作](../cds/reference/design-loop.md#同页协作)核对正式站、主线和同页在途修改。用联合测试证明双方行为都保留，在原线程回写涉及的画面、变更来源和结果。

- 已在同次自检中核实 `permissions.feedback` 时直接复用。只需反馈时用 `cdscli --workspace-credential setup-check --host <CDS 地址> --project <项目 ID> --skills cds-build --design-access feedback`。只处理一版时优先[按任务申请临时权限](../cds/reference/auth.md#按任务申请临时权限)。持续反馈确实缺权且已核实 `design_scope_required` 原因时，才用 `cdscli --workspace-credential connect --host <CDS 地址> --project <项目 ID> --design-access feedback --agent <智能体名称>`。
- 仅该反馈申请需要系统管理员在「授权申请」点击「批准实施反馈」。等待中断时重跑同一命令，沿用原申请。领取后复检。登记实施缺权不能靠反复申请反馈解决。
- 实现方不发稿件版本。要改稿就写实施反馈，由设计方并进下一版。你发了新版本，设计方手上会缺这一版的稿件，后面的版本就发不出去。设计方确实不在、用户明确让你代发时，先用 `release.mjs sync` 对齐再发，并在反馈里说明发了哪一版、改了什么。
- 已有同版实施反馈就回原线程。首次登记用 `cdscli --workspace-credential design feedback-create <稿件编号> --version <目标版> --category implementation --title "<标题>" --body "<反馈内容>"`，回读回执的稿件编号、版本和反馈编号。
- 先按 [CDS 设计闭环](../cds/reference/design-loop.md#六实现方按交接清单实现) 在同版反馈里回复验收项、做法和待澄清点。**先打通最短的一条真实路径**（真实接口、真实模型、预览地址上从入口走到结果），再按项目规则写测试和铺开，真实走查不留到最后。每做完一段用 `states.mjs --page <预览地址>` 查画面。发现不兼容的差异时，把文件和理由写回同一线程。
- 交还前，把实施中调整的业务规则、交互或数据流写入原稿固定版的「记录 → 反馈和资料」，沿用同版实施线程。逐项写清原约定、实际做法、原因或已确认的需求、相关画面和验收项、实现提交、运行编号，以及后续设计应保留的行为。待确认的取舍也在同一线程澄清。
- 请求正式取证前，先在本机试查。解开稿件原包，在本次代码的 `cds/` 目录运行 `pnpm design:trial --package <稿件目录>`，用正式取证的程序跑完全部画面和操作场景。多人并行或重复使用 `--out` 时，以本次打印的目录为准，保留彼此的报告。
- 复查同一份输入时加 `--retry <上轮 result.json>`，只重跑上轮程序未通过的画面主题和场景。按上轮摘要找回原图。跨屏同项先查共用组件，单屏本次未复现仍保留原记录。换了稿件、提交或前端构建，用 `--only <画面编号,画面编号.dark,场景编号>` 查受影响项，范围不确定就完整试查。指定画面会连同该画面的操作场景一起查。报告写清本轮未查和待核对项。
- 分开读程序失败、待核对规则和操作场景。对照 `result.json` 里的检查编号、测量依据和两张图。原稿与协作者已经上线的行为冲突时，在原反馈说明差异和要保留的行为，请设计方复核，不为消除图差回退线上入口。修复后逐张核对，按授权部署并请求正式取证。试查结果不作为验收证据。
- 实现方负责对照和视觉验收所需的实拍。核对画面的实际地址和可验证的就绪状态，需要补充时用 `design bind <稿件> --version <目标> --file <页面绑定.json>`。把已部署的实现提交锁进验收运行。
- **真实预览页面自动保真与实拍回填（避免「只验草稿/设计稿、真页面走样」）**：部署到真实分支预览后，必须对**真实预览地址**运行 `node <技能根>/cds/scripts/design/fidelity.mjs --dir <稿件目录> --live-url <真实预览地址> --all-screens [--storage-state <登录态.json>] [--themes light,dark] --upload-visual --design <稿件编号> --run <验收运行编号> --commit <实现提交SHA>`。脚本会在同视口（桌面 `1280×800` / 手机 `375×812`）逐屏对比真实部署页面与正式稿/源草稿的 DOM 结构、配色、溢出、暗色遮罩与像素相似度，生成 `checks/real-page-fidelity.json`，并自动通过 `cdscli design visual` 回填实拍 PNG 与 `V-01..V-10` 实测证据，直接点亮 CDS 验收页的「并排 / 卷帘拉杆 / 叠加」对比器。真页面保真未过线或未回填实拍前，不得宣称实现已完成。
- **先合主干再更新线上与框架反哺闭环**：代码交付严格按「本地构建单测 -> PR 且 CI 全绿 -> **先合并到 `main` 主干再更新线上** -> 桌面浅色/深色与 `375px` 窄屏真机复验」执行；若本轮落地提炼出新的跨页视觉或交互规律（如无横线表面层次、同排控件统一、渐进披露或深色同步规则），同步更新仓库 `.design/` 规范并按 `cds-design` 发布新版框架，交付 `adoptionUrl` 由项目成员点击「确认采用」（详见 [视觉协作方法论](../cds/reference/visual-contrast-workflow.md#四拍板落地与框架同步闭环)）。
- 用项目已有的验收写权限按[取证步骤](../cds/reference/design-loop.md#六实现方按交接清单实现)逐画面回读实拍、视口、主题和结论，确认稿件的对比可打开。把运行编号和实现提交留在稿件里，请设计方独立复核。
- 新式验收轮次按 [CDS 验收检查项](../cds/reference/design-intake.md#验收检查项)执行。先锁定部署和检查项，主动请求 CDS 重放能运行的检查项。遇到「查 <稿件> V<版本> 还没查的检查项」（旧说法「答 … 没答的题」同样处理）时，从该稿件的运行回读 `taskId`，用验收中心领取并逐项提交证据。圈注和截图附在对应断言上。由 CDS 或另一身份判定。原型自检、旧运行和不同提交的实拍按各自来源回读。
- 同页多人联测前先读[同一画面多人取证](../cds/reference/acceptance-reports.md#同一画面多人取证)。按已锁定的检查项和断言保存对应截图与圈注，缺哪项只补哪项。
- 回复固定稿件链接、实施版本、实现提交、验收运行和仍待处理的条件。遇到缺失条件时在原线程记录精确的待办和处理人。有权成员负责独立签收。

## 4. 无人值守：用户不传话

用户要求「自己去取」「定时去拿」「睡一觉起来做完」时，按 [无人值守接棒](../cds/reference/design-intake.md#无人值守接棒) 循环：

已正式指派时，按[从稿件链接接续](../cds/reference/design-intake.md#从稿件链接接续)执行 `watch.mjs pickup --side impl`，在原反馈写明本轮结果后用 `watch.mjs pass --side impl` 交回并核对接收状态。等待中的会话继续监听，未收到时不报开工。老稿件还没有控制权记录时先用 `watch.mjs check` 核对意图与身份。只有项目负责人专属的决策或签收才进入用户待办。

用项目里自己的智能体身份回复，不借用户的账号，否则交接名单里找不到实现方。
