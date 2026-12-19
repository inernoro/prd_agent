# CDS 设计接入

从 CDS「设计」页的「接入 Agent」复制标准口令，再交办「请按说明接入并提交当前设计稿」。接入链接使用 `target=existing`、项目 ID、`skills=cds` 和 `mission=design-publish`。交付者和接收者通过项目里的私有稿件、版本和回执协作。

> **权限与防打扰边界（自由画板 vs 正式设计稿）**：
> - **自由画板（`BRD-*`，Demo 与前端探索首选）**：**免申请 `design-publish` 权限**。任何项目成员登录态或常规项目级凭据（`cdsp_`，无需绑定 `designAccess: "publish"`）均可直接调用 `/api/projects/:projectId/design/boards*` 与 MCP `/api/projects/:projectId/design/boards-mcp`（含 `cds_framework_list`、`cds_framework_get_template`、`cds_framework_validate`、`cds_board_create`、`cds_board_put_frame`）。新建画板默认 `visibility: "personal"`（属于个人工作区，不出现在团队共享《设计》主页或其他同事列表，绝不干扰他人；直达链接仍可只读预览或一键复制为个人副本；需要协同时可一键「共享到团队」，并预留 `teamId` 多团队隔离）。
> - **正式设计稿（`DSN-*`，实施基线与客观验收）**：发布正式稿件包（`/packages`）、发布框架（`/frameworks/publish`）、程序交接检查与把画板胜出画框转为正式设计需求（`promote-requirement`）**必须具备 `design-publish` 权限**，按下方流程自检或申请。

> 多方修改同页时先读[画框协作步骤](design-loop.md#多人续改同一画框)。画板按原修订号写入，正式稿按原版本续版。已交付的改动、批注与原型需要一起核对。

## 开工前

`connect`、`setup-check` 和 `design intake` 中的 `actor` 给出当前工作区角色。`design-agent` 负责设计，`impl-agent` 负责实现，`person` 是成员，`agent` 的具体分工待核对。`scope` 是本次检查的范围，`credential.designAccess` 和 `permissions` 表示可用能力。两方都可发布时也按实际角色工作。

用 `design control <稿件编号>` 或 MCP `cds_design_read` 的 `{"view":"control","id":"<稿件编号>"}` 只读核对 `continuation.actor`、`holder`、`action`、`next`。旧实例缺少角色或回执不一致时优先重读原稿。保留原授权和现有指派，勿按项目写权限或智能体名称猜测角色。正式接收仍按下文「从稿件链接接续」办理。

1. 在当前工作区运行 `cdscli --workspace-credential setup-check --host <CDS 地址> --project <项目 ID> --design-access publish`。设计发布用 `publish`，实施反馈用 `feedback`，读取资料用 `read`。自检通过即复用授权。当前工作区缺少所需权限时，保持原主机、项目和角色，运行 `cdscli --workspace-credential connect --host <CDS 地址> --project <项目 ID> --design-access publish --agent <智能体名称>`。系统所有者到「项目」页右下角的「授权申请」核对项目和角色后批准。等待中断时，在同一工作区重跑原接入命令继续领取，保存后再次自检。已有可用普通项目绑定且缺设计权限时，从同一仓库的独立工作区接入设计。
2. 用 `cdscli --workspace-credential design intake` 核对项目、框架和稿件。每条读稿、同稿发布、反馈回填或框架命令均带 `--workspace-credential`，复用本次自检核对的工作区绑定。可以在命令中带上 `--host` 和 `--project` 进一步校对目标。MCP 从同一工作区以 `node <CDS 源码>/cds/mcp/src/server.mjs --design` 启动。确认 MCP 绑定的是自检通过的同一项目凭据时，可以调用 `cds_design_read` 并传入 `{"view":"intake"}`。无法确认时，使用已通过自检的 CLI 工作区模式。接口为 `GET /api/projects/:projectId/design/intake`，当前协议版本为 `1`。从 `requirements` 按约定的 `designKey` 读取已确认需求原文、来源计划和对话。

交给设计的需求以系统所有者确认的原计划为来源。接入清单同时提供 `designs`。相同标识已有稿件时用原稿 ID 和读到的最新版续版，尚未有稿件时才用该标识发布首稿。指定的需求查不到时先核对项目与标识，请项目管理者从原计划交给设计。开工前有问题时，用 `cds_design_feedback` 的 `brief.reply`，提供 `designKey`、回读的 `expectedVersion`（即需求的 `planVersion`）、`requestId` 与 `body`。CLI 用 `cdscli design brief-reply <designKey> --expected-version <planVersion> --body <说明>`。服务端把澄清与需求原文一起回读，人和设计智能体可在同一处回复。
3. 先从清单定位与用户目标有关的稿件。按 `designId` 与 `latestVersion` 固定原稿，按框架 ID 与版本读取规则。目标项目、原稿、基线、改动范围或权限依然不明确时，在修改和发布前一次提清问题。已读到的信息直接采用。不同项目或已存在的历史相似稿件均按实际 ID 与授权范围处理。

同一工作区的设计凭据到期时，使用原接入口令续接。CDS 会核对原凭据，获批后保留原稿作者身份。自检失败时保留脱敏的凭据类型、项目、已确认的权限和请求编号，按回执核对绑定。

已有设计授权仅来自进程环境时，可使用未带 `--workspace-credential` 的命令自检。通过后在同一环境继续使用该凭据读稿、发布和回填。

技能需要更新时，从接入说明提供的 `/api/skills/cds-pack/download` 匿名下载归档。用本机工具解压并核对 manifest，将清单中的全部技能装到当前工作区，再以原来的设计授权自检。Windows 检出的技能文本只有 CRLF 与 LF 的差异时可以通过自检。

## 决定写入动作

| 意图 | `cds_design_publish` 的字段 | CDS 中的结果 |
| --- | --- | --- |
| 新稿 | `intent=create`，稳定 `designKey`，独立稿件子目录 | CDS 分配稿件 ID，从 V1 开始 |
| 同稿修订 | `intent=revise`，现有 `designId`，读回的 `expectedVersion` | 原稿件新增一版 |
| 新模块的首份稿 | `intent=create`，采用新模块段的 `designKey`，独立稿件子目录 | 新模块的独立稿件 |

`designKey` 使用 `module/draft`。两段用稳定的小写字母、数字和连字符，标题、文件名和换智能体都沿用原稿件接入标识。模块下可以有不同的稿件标识。`design.json.group` 用于页面展示分组。旧稿没有接入标识时，先用原 ID 续版。如已确认长期标识，可在一次已授权的续版中同时绑定。接口对项目内相同标识或已登记目录拒绝重复新建，过期基线须回读新版。已有稿件后，未声明意图的旧 Agent 可按原 ID 续版，新稿使用明确的创建动作。

同项目有设计写入权限的人或智能体可在原稿续版，以接入清单的 `canRevise` 为准。开启项目凭据共享的项目可直接复用该项目已签发的有效凭据。每版记录实际提交身份，续版沿用原稿、来源和反馈。并行出稿遇到版本冲突时，读取原基准与最新版本的差异，合并要保留的修改，用最新版本号再提交。

## 发布框架

接入清单的 `permissions.frameworkPublish` 为 `true` 时，已授权的设计智能体可以直接发布。按接入说明更新 CLI，复用当前项目的设计发布授权。

1. 从接入清单的 `frameworks` 查重。首发选一个稳定的框架编号，`expectedVersion` 填 `0`。后续沿用原编号，`expectedVersion` 填刚回读的 `latestVersion`。
2. 准备 JSON 材料，包含 `tokens`、`components`、`rules` 或 `skeleton`。可附 `charter` 说明初衷、适用范围、维护人及示意稿编号和版本。材料来自稿件时，先按固定版号读取规范与素材。
   `tokens.build` 说明这套框架对应的正式前端，脚手架和门禁 G-10 会读它，没写时按 CDS 前端处理：
   - `web`（前端目录）、`shellFile`、`shared`、`lazyPlaceholders`、`omitAssets` 写进新稿的 `prototype.json`；
   - `shellMarker` 是正式壳体在构建产物里的标记，`readySelector` 是首画面的就绪选择器；
   - `starter` 是仓库内的起步页面目录，新稿的 `src/` 从它复制。
3. 运行 `cdscli --workspace-credential framework publish <框架编号> --title <名称> --file <材料.json> --source-commit <提交> --expected-version <版本>`。提供仓库相对 `--source-path` 后，CDS 在已同步项目 Git 中能找到对应提交和目录时会核验材料。
4. MCP 使用 `cds_design_framework_publish`，提交 `frameworkId`、`title`、`material`、`sourceCommit`、`expectedVersion` 和 `requestId`，可另附 `sourcePath`、`charter` 和 `note`。接口为 `POST /api/projects/:projectId/design/frameworks/publish`，额外传 `type: "framework.publish"`。
5. 用 `cdscli --workspace-credential framework show <框架编号>` 或 `cds_design_read` 的 `framework` 固定版回读，核对项目、版本和来源提交。网络中断时复用同一请求编号和内容。版本冲突时回读最新框架再提交。

新版本发布后可在「设计 › 框架」预览。试用时在稿件里明确填写 `frameworkVersion`。项目成员在框架页「采用」中确认切换，已配置该默认框架的模块会为新稿选用新版本。

## 出稿与发布前自查

出稿的顺序在 [设计闭环](design-loop.md#三出稿)。这里是稿件本身的要求。每次新稿和大改发布前逐条回答，结果写进交付说明；小改只回答被改动碰到的。问题由设计方在发布前发现，不留给用户。

| 原则 | 发布前要回答的问题 |
| --- | --- |
| 基线即约束 | 逐画面对照实施基线，每处差异写明有意改动还是回退。首稿以确认的需求、采用的框架和正式页面为依据 |
| 全能力展开 | 与用户对齐的每一项独立能力、关键弹窗、编辑态、只读嵌入态与窄屏态是否都在 `screens[]` 展开为可直达的独立画面，没有藏在二次点击后？每屏缩略图是否与实际打开画面完全一致？ |
| 重点优先 | 谁来这一页、第一件事做什么？首屏是否先给这件事？顺序：等我处理 → 新变化 → 进行中 → 参考资料 |
| 每样东西有根 | 需求和稿件归到哪个模块？写明负责人、状态和下一步 |
| 变化可见 | 新稿、新版本、新反馈是否有「新」标记，看过之后是否消失？ |
| 动作可预期 | 每个按钮做的是不是它写的事？一页是否只有一个主动作？不可逆操作是否放在次要位置并二次确认？ |
| 一个状态一种写法 | 阶段和待办是否分开？同一件事是否只出现一次？ |

每改一处，按原则把同类问题一起修掉。验收项写意图和可测量的结果，例如「页头第一行在 1024 宽下不折行」，不写死布局细节：写死的布局会被实现方照做。

### 角色与注意力

稿件是给人和智能体一起用的。标签按协作中的角色分，不按信息类型分。每页只有一个主角，其他内容围绕它展开。

**三个角色**，每个角色一个标签：

| 角色 | 谁 | 包含 | 怎么做 |
| --- | --- | --- | --- |
| 交付 | 人 + 智能体 | 原始需求、画面、说明、反馈、资料 | 讲清要什么、长什么样、为什么这样 |
| 验收 | 人（以后自动化）+ 智能体 | 各验收手段（见「验收」） | 按客观规则执行。结论由条目算出，不能手工勾 |
| 记录 | 主智能体 + 子智能体 | 版本、定稿、验收运行、反馈往来 | 发布、验收、反馈时自动写入，人不手工修改 |

- 每个验收手段都写明由谁执行：人工核对由人做，以后改为自动化；冒烟测试由自动化执行；其余由智能体执行。
- 鼠标停在标签上时，提示这个角色由谁组成。

**注意力规则**：

1. **一页只有一个主角。** 稿件页的主角是画面。打开稿件先看到画面，不是一堆文字。
2. **文字跟着画面走。** 画面旁只放当前这一屏的需求、说明、反馈和资料，每段最多三条，并随画面切换。全文放到第二层，在画面上方打开；关闭后回到刚才那一屏。
3. **按角色分区。** 同一个角色负责的东西放在一起。例如需求、画面、说明不分成三个标签，都放进「交付」。
4. **只有要动手的才占注意力。** 徽标只用来标待办，一个角色只显示一个数字。

**需求可追溯**：

- 交付里能看到原始需求：来源、交接、原文和需求方的回复。
- 每条需求条款都对应验收项。条款结论由验收项算出：没有验收项是「漏项」，有一项失败是「不通过」，全部通过是「通过」，其余是「待验证」。
- 画面旁的需求段是从验收项所在的画面反推出来的，所以每条验收项都要写明画面。

发布前，对每个标签回答三个问题：
- 打开后第一眼看到的是什么？
- 那是不是这个角色最要紧的东西？
- 首屏有多少文字和当前画面无关？

### 程序做门禁，智能体只做输入

能用程序判的不交给智能体。智能体只负责内容、文案和取舍；不满足规则，程序按编号驳回，修改后重跑，直到通过。例外只能登记在例外文件里，由人确认。版本差异和版本登记也由程序写，不手工维护；没有 git 时，从 CDS 下载两版归档比较，结果一样。

程序在本技能的 `scripts/design/` 里，对任何稿件目录都适用，不用复制进稿件包。发布只走固定命令，版本号由程序推算：

```bash
# 续版动手前先对齐：别人在你之前发过版本时，先预览双方变化。加 --merge 后再次核对并合入，无冲突才登记
node <技能根>/cds/scripts/design/release.mjs sync --workspace-credential --dir design/<目录> [--merge]
# 发布前：版本差异、交接场景、真实模型、各种状态和机器，再运行门禁。通过后打印发布命令
node <技能根>/cds/scripts/design/release.mjs check --dir design/<目录> [--full <实现所在版本>] [--checkout <CDS 检出>]
# 发布成功后：回读逐文件比对，等 CDS 的交接检查跑完，写 versions.json，打本地 tag
node <技能根>/cds/scripts/design/release.mjs register --dir design/<目录> --commit <来源提交> [--design <稿件编号>]
```

- **谁发版本**：稿件版本由设计方发布。实现方要改稿，写成实施反馈（原约定、实际做法、原因、相关画面），由设计方并进下一版。
- 只有链接时，先按下文的单链接流程只读接手。已获续稿任务且本地没有稿件时，用 `cdscli --workspace-credential design delivery <稿件> --version <起点版> --out <空目录>` 取回。按现有授权在独立工作区留存提交。若登记里有旧版、本机却无对应提交，`sync` 的 `restored` 会列出能从 CDS 核实并补回的版本。核对后加 `--merge`。来源提交始终用原值，本地快照只用来计算差异，无需对方推送或更换凭据。
- **版本撞车怎么办**：你要发 V10，CDS 上已经有别人发的 V9，而你没有 V9 的稿件。不用找对方要：CDS 存着整包，`sync` 预览差异，`sync --merge` 核对后合并并登记。冲突时按[同页协作](design-loop.md#同页协作)保留两份稿。`check --workspace-credential` 会在动手前先看，有更新的版本就停下，不等到发布才被退回。
  - 合并以你出发的那一版为共同起点：只有一边改了就用那一边；两边都改了按行合并；同一处都改了才算冲突，列出来给人定。
  - 原型、自检、截图和版本差异不合并，合并后重新生成。
  - 不覆盖、不删除别人已经发布的版本，也不跳号。合并后你发的就是 V10，V9 的内容已经在里面。
- **完成由程序判定**：`register` 成功才算这一版完成。它先回读 CDS 上这一版的交付文件，逐个和来源提交比对；有交互验收项时再确认 CDS 交接回执是「通过」。任何一条不满足就不登记，不能对用户说做完了。已发布的版本不能原地改，补救是下一版只补缺的部分。
- 本地检查要检出里的运行器和 playwright（`--checkout` 或 `CDS_WEB_CHECKOUT`，检出的 `cds` 里装好依赖；也可用 `CDS_PLAYWRIGHT`、`CHROME_PATH` 指定）。
- 首发后第一次登记要带 `--design`。已经发布过、但还没有 `versions.json` 的稿件，先用 `--version <已发布的最新版>` 补登记，再出下一版。
- 自检没通过（包括未验证）的项，登记在稿件目录的 `tools/gate-allow.json` 里，写负责人和理由。新增例外要人确认。
- 本地和 CDS 运行同一份判据（`cli/design-publication-rules.mjs`）。G-10 和 G-12 只在本地查。
- 不能出现在包里的真实站点，用环境变量 `CDS_DESIGN_FORBIDDEN_HOSTS` 传入，不写进稿件包。
- 单独算两个版本的差异：`version-diff.mjs --dir <目录> --from v<旧> --to v<新>`。交换两个参数就是回退方向。
- **交接清单由程序生成**：`check` 同时按目标生成稿件根目录的 `交接清单.md`（`handoff.mjs`），起点是实现方的实施基线（`--baseline`，没给就取 `--full` 的第一个起点）。它是交给实现方的唯一一份清单：
  - 按目标列验收项，标出相对实施基线新增、改了、不变；
  - 写明整份应用哪个源码差异；
  - 附回复模板：实现方按验收项编号逐条回复，没提到的编号视为没有接受。
  - 目标写在 `design.json.goals`（`id`、`goal`、`doneWhen`、`items`，在别的稿件里的写 `where`）。目标引用了不存在的验收项、或没写「怎么算做到」时驳回。
  - 不要在其他文档里另写一份「交给实现方」。

### 稳定、因果、有用

页面完成以后，按下面三条再审一遍。

**标签以上一动不动**：切换标签时，页头、标题、标签、动作的位置和大小都不变。
- 所有标签用同一个上边距；页头每一行固定高度，不随内容变高变矮。
- 管整份稿件的控件（版本、大屏、「···」）每个标签都放在同一个位置。只管某一块内容的工具跟着那块内容走，例如画布工具放在画面角上，不进页头。
- 某个标签暂时用不上的控件留在原位置、设为不可用，并提示原因，不要拿掉或挪走。
- 自检：在几个标签之间切换，量各元素的位置，误差为 0。

**先讲因果，再讲进度**：结论页先回答「为什么还不能完成」。
- 逐条列原因，每条写三件事：挡住了什么、影响哪条需求和哪个画面、从哪里处理。
- 根因排第一。例如预览提交没核对上时，补证据和签收都做不了，它就是根因。
- 同一个原因造成的多处问题合成一条，例如「缺少手机实拍 → A-07 浅色、深色」。
- 最后写一句：处理完这几条，哪个动作才能做。
- 给出「需求条款 → 验收项 → 条款结论」的追溯，以及「画面 × 结果」，让人看出问题集中在哪。
- 记录按版本写因果：这一版处理了什么、之后发生了什么。新版本里的修改，在定为实施基线之前不在实现里，要写明。

**没有区分度的不放**：
- 每行都一样的列、和别的列重复的列都删掉，例如全是「已启用」的列，或和进度条重复的状态列。
- 页面上的几个数字要说清口径和彼此的关系，例如「项」是验收项，「处」是验收项 × 视口。
- 给智能体看的标识（技能名、内部编号）放进悬停提示或详情，不占人读的位置。

**只写能推出的因果**：数据推不出因果时，只把事实并列，例如「同一画面在基线的验收里 A-02 不通过」，不替读者断定是哪一条造成的。

### 信息分层

「重点优先」和「一个状态一种写法」落到卡片、页头和详情上，按下面的规则。出稿前先把一页上会出现的信息逐条归类，再决定放在哪。

卡片和列表行上的信息分八类：

| 类 | 回答什么 | 卡片上 |
| --- | --- | --- |
| 身份 | 这是哪一份（缩略图、标题） | 放。标题一行，超出省略 |
| 变化 | 上次来之后有没有变（新稿、新 V4） | 放在缩略图左上角，有才出现，看过后消失 |
| 状态 | 到哪一步、结论是什么 | 放，只放一个 |
| 时间 | 多新 | 和状态同一行 |
| 待办 | 要不要我做什么 | 不重复。由「等你处理」这类分区表达 |
| 出处 | 谁做的、第几版 | 放到列表模式和详情 |
| 关联 | 框架、评论数、标签 | 放到列表模式和详情 |
| 明细 | 为什么是这个结论（自检明细、失败规则） | 不上卡片，放进详情 |

规则：

- **卡片**：文字最多两行，第一行标题，第二行状态和时间。缩略图上不贴和状态重复的标记。
- **状态**：一种对象只有一套状态词，三四个就够，每个都要说得清怎么离开这个状态。没人能「处理完」的记录（例如作者自检）不是状态，否则会一直挂在卡片上。卡片、分组、筛选、页头都用同一套词。
- **数字**：标签和分区上只放要动手的数（等我处理的、不通过的），只用一种写法（数字徽标）。总数、版本数这类只是信息的数不放。
- **顶部**：
  - 内容前的横条越少越好，不重复上一层已经给出的信息（例如稿件页头已有版本和基线，交付区就不再写）；
  - 同一行左右空着时合并（例如画布工具和版本动作分放两行的右边，省出一整行给预览）；
  - 简短状态并进主控件。影响下一步的原因保持可见，补充说明支持键盘和触控展开。
- **详情**：
  - 一条反馈或需求就是一个要求，按编号、大标题一条一条列：诉求 → 怎么算解决 → 问题 → 依据 → 往来；
  - 登记时诉求和怎么算解决必填，关闭时在复核说明旁对照「怎么算解决」。没有要求就没有约束；
  - 资料按「为什么要看」编号分组，每组写一句用途；
  - 验收先给一句结论（还差几件、差什么），再列要补的。

每一页先写下它要回答的问题，再按编号、大标题一条一条列。回答不了这个问题的内容，移到它该在的页，不在这一页重复。常见的三类页面：

| 页面类型 | 例子 | 怎么列 |
| --- | --- | --- |
| 流程类 | 做法验收、开始出稿 | 先给一句结论，再给编号的下一步：只有当前一步高亮并给主按钮，后面的写「先完成第 N 步」，已完成的打勾。还没开始的结果不要铺成「条目 × 视口」的矩阵，按状态分组 |
| 文档类 | 思路、交付说明 | 不管作者用什么标题，按意思归到固定顺序（目标 → 关键取舍 → 本版改动 → 依据 → 待定），其余小节按原顺序放在后面。顶部放目录，旧的「回顾」默认收起，开头的说明收成一行小字 |
| 对照类 | 规范、版本对比 | 先给差异，每条写「新增 / 修改」、「类别：名称」和一句说明。不出现原样 JSON 和内部编号，表头不算一条 |

改版式时，核对每条状态的含义、限制和恢复方式。保留「暂时无法核对当前预览提交」一类操作原因。遇到与稿件、实现或部署记录冲突的说法，按实际记录修正。发布前用同画面对照图检查这些信息。

### 导航

页头、工具栏和标签按下面的规则规划。出稿前把一页顶部的每个控件列出来，逐个决定留、缩、藏、并。

- **按使用场景安排**：
  - 核心状态（例如版本）和常用动作（例如大屏、评论、单屏 / 全部）留在外面；
  - 一次性设置（例如命令行、接入 Agent）合成一个菜单；
  - 偶尔用、只有少数人用的操作（例如定稿、撤销定稿、设置评审人、框架候选）放进「···」面板。
- **同一件事只用一个控件**：
  - 缩放用一个菜单，不用「− 适应 +」三个按钮；
  - 二选一用一个切换按钮；
  - 附属信息并进主控件，例如选择框直接写「V4 · 最新 · 基线 V2」，不再另放标记。
- **面包屑只表达位置**：
  - 写法是 `产品 / 模块 / 项目 ▾ / 文件夹`，到上一级为止，当前页由页面标题表达；
  - 项目这一段就是项目切换；
  - 标签、版本、筛选是页内状态，不进面包屑；
  - 有了面包屑，页面里不再放返回按钮或第二条路径；
  - 详情页在手机上只留「‹ 上一级」。回到模块入口可继续切换项目。
- **工具跟着它管的东西走**：只作用于画布的控件放在画布上或画布那一行，管整份稿件的放在页头。同一组控件在不同页面换位置时，写清每种页面放在哪。
- **先问每页回答什么，再决定合并标签**：标签按角色分（见「角色与注意力」），一个角色里的页再按下面的规则合并：
  - 用同一块内容的合成一页，例如预览和对比是同一块画布的两种模式；
  - 同一读者、同一目的的合成一页，例如思路和规范都是写给实现方读的；
  - 和别的页重复的内容并过去，不在两处各放一份；
  - 合并后旧地址要照常打开。

### 验收

稿件的验收项和验收页按下面的规则设计。按规则验收会漏掉位置、对齐、遮挡、原样内容这类视觉问题，所以必须加上逐画面对照和固定的易漏清单。

**手段**：全部列出，每个写回答什么、由哪个技能执行。

| 手段 | 回答什么 | 执行技能 |
| --- | --- | --- |
| MECE 覆盖 | 该验的有没有漏、有没有重复 | `risk-matrix`、`acceptance-test-design` |
| 对照图 | 实现和稿件逐画面是否一致 | `design-replication`、`cds-skeleton-review` |
| 视觉 | 位置、对齐、遮挡、深色、视口等易漏项 | `create-visual-test-to-kb`、`issues-visual-run` |
| 历史易错 | 以前出过的问题这次有没有再犯 | `stable-smoke`、`create-visual-test-to-kb` |
| 流程 | 按角色走完关键任务，每一步对不对 | `acceptance-scenario-orchestrator`、`flow-trace` |
| 人工 | 机器判断不了的，由人按清单核对 | `acceptance-checklist`、`human-verify` |
| 冒烟 | 部署后关键页面和接口能不能用 | `smoke-test`、`stable-smoke` |
| 验收债务 | 还有哪些说了但没证明 | `acceptance-debt-loop` |

**启用**：
- 手段全部列出，但只启用这份稿件需要的。
- 没启用的上锁：写理由，能看做法和示例，不显示空白结果。
- 启用后它的条目计入验收，签收前必须完成。

**进度**：
- 每个启用的手段有总进度（完成 x/n、有问题数）和逐条状态。
- 总状态只由条目算出（未开始、进行中、完成 · 有问题、已完成），不能手工勾，避免「里面全打勾、外面没通过」。

**逐画面对照**：一个画面在一个视口和主题下一行，列是 画面 · 验收方式 · 对照图 · 实现图 · 结论；点开并排或叠加对图。

**通用视觉检查**：每个画面都查。
- V-01 位置
- V-02 对齐（≤ 1px）
- V-03 遮挡与裁切（边缘由 G-13 的 `states.mjs` 查，线上页面用 `--page <地址>`）
- V-04 溢出与滚动
- V-05 原样内容（Markdown 符号、JSON、内部编号、凭据串）
- V-06 一种写法
- V-07 深色（对比度 ≥ 4.5）
- V-08 视口（手机 375、Windows 125% 和 150%）
- V-09 状态（空、加载、出错、过期、无权限）
- V-10 数据规模

**证据规则**（给 AI 验收时尤其要守）：
1. 同视口、同主题、同状态、同数据规模才算证据；截图要在干净的环境里取，不用长时间运行过的浏览器。
2. 测量项写数值，对图项写在哪个区域看到了什么；只写「一致」按缺证据算。
3. 先列出查过的区块（页头、标签、主体、浮层、底部），再判通过。
4. 缺实拍、缺证据的不能签收。
5. 叠加出现的差异逐个解释：有意还是问题。

**历史易错**：缺陷、工单、线上吐槽里出现过的问题（例如翻页按钮不齐、按钮不用公共组件），同类合成一条，写来源和次数、怎么查、适用画面。出现过就永久检查，不因为通过了就删掉。

**每个手段都要写清楚**：怎么做（3 到 5 步）、看示例（用虚构数据从头做一遍）、通过标准、谁做、什么时候做。实现方第一次做时照着走。

**注意**：CDS 限制一份稿件最多 60 条验收项。超过时合并同一页面、同一目的的条目，不要删掉检查内容。

### CDS 预览容器

用[正式宿主预览](#按正式宿主预览)的 CLI 在本机核对入口、主题、控制台和 CSP 记录。测试嵌套画面时收集所有框架的错误。手机按 375×812 CSS 像素和触控模式测量，可使用 Playwright 移动设备参数或 DevTools 设备模拟。

## 提交与交付

- `design.json.project` 等于绑定的项目 ID。保留适用的固定框架和画面编号，包含 `design.json`、`思路.md` 与清单声明的单文件 HTML。标准新建由服务器分配 ID，清单和请求均省略稿件 ID。续版可沿用清单中的同稿 ID。
- 在工作区仅提交获授权的稿件子目录。若没有 Git 作者配置，可为本次提交指定智能体自己的作者身份。CDS 根据获授权的身份记录发布者。使用 `cdscli --workspace-credential design publish --private --dir <稿件目录>`，按新稿或续版附上相应参数。提交保留在本地，稿件及归档摘要存入已获授权的 CDS 项目。
- MCP 通过 `cds_design_publish` 传 `sourceMode: "private"`、`zipPath`、本地 `sourceCommit`、仓库相对 `sourcePath`、`requestId` 和意图字段。用本地提交导出稿件目录的 ZIP，放在项目工作区内，避开 `.cds` 和 `.git`，稿件门禁上限 3.8 MiB。HTTP 使用同一项目的 `/design/packages`，内容为 ZIP，其余字段通过查询参数传递。
- 已获授权并已存在于项目 Git 的材料可以沿用 Git 核验方式。CDS 分别显示 Git 核验证据和私有归档。
- 在 `note` 记录原版、改动画面、原因和待核验项。发布后按回执的 `designId` 与 `version` 回读，核对项目、源提交和归档摘要。响应不确定时以原 `requestId`、来源、意图和稿件内容重试。设计接入按 ZIP 内的文件内容识别重试。接收者从同一项目回读固定的新旧版，定位差异后复拍受影响画面。缺实拍仍标待核验。
- 私有发布的版本摘要 `sha256` 来自上传 ZIP 的原始字节。清单同时保留每个文件的 `sha256` 和原型的 `prototypeSha256`，用于分别核对交付文件和原型。


## 完整交付资料

- 原型、清单、设计思路、交付说明、开发与设计文档、可重建源码、框架草案、验收对照图和自检可一起提交。声明过的资料用包内相对路径，可用中文。版本会保留原 ZIP，以及每份文件的路径、类型、大小、摘要和可识别的文档章节。未知类型的附件也可按版本下载。附件内容是工作材料。
- 设计库封面由 CDS 在发布后从本版原型默认入口自动生成。交付包省略首页封面截图。画廊的画面缩略图由 CDS 按画面目录补齐，验收按对应版本和实现提交取证。
- `design.json` 可用 `docs` 列出设计、开发和决策文档，`source` 指向用于重建的源码，`frameworkDraft` 指向框架草案，`prototypeVersion`、`date`、`notes` 补充作者交付说明。CDS 自己记录稿件版本和发布时间。
- 画面共用入口时，可用 `entryActions` 依次选择原型内可见控件，用 `entryReadySelector` 声明原型状态就绪标志。它们随版保留。框架自动测量切换状态后等待对应的就绪标志，缺少状态证据时记录为待验证。`impl` 和 `readySelector` 用于打开与验收对应的实现页。画面与声明的行为不符时，先查看该版材料并提反馈。
- `cds_design_read` 的 `delivery` 读取固定版资料与验收缺项，用 `{view:"file",id,version,path}` 原文分段回读。接着传响应的 `nextOffset`，已到结尾时它为空。可以从稿件的「交付」下载原包或单个文件。继续使用历史版本的来源记录、原型、思路及验收数据。
- 作者的原型自检负责记录原型状态。实现路径、实现分支的验收证据及真人签收继续由各自的入口独立记录。共用入口不明确、缺实拍、缺实现地址或缺探针时，在反馈中说明要补的内容和复核方法。

## 交接检查

发布私有稿件后，在「记录 › 反馈和资料 › 交接检查」查看原型操作结果。可以先保存草稿、预览并讨论。新的实施基线和升级目标须通过 CDS 的交接检查。早于此规则已经登记的实施基线可按原记录回退。

关键操作在验收项声明 `interaction: true`。在 `design.json.handoff.cases` 用场景覆盖这些验收项。每个场景指定已声明的画面和主题，从进入该画面开始，以结果检查结束。一个场景可以覆盖同一次操作的多个验收项。设计有多条输入入口、不同记录或失败恢复时，用不同的虚构样例分别跑通。 单稿的场景容量以接入清单中的 `handoffCaseLimit` 为准。CDS 分批打开浏览器执行，平台中断后沿用本版重跑缺项。

```json
{
  "handoff": {
    "cases": [{
      "id": "open-selected-record",
      "title": "进入所选记录",
      "screenId": "records",
      "ruleIds": ["A-01"],
      "steps": [
        { "action": "remember", "selector": "#record-b", "check": "attribute", "attribute": "data-record-id", "as": "selected" },
        { "action": "click", "selector": "#record-b" },
        { "action": "expect", "selector": "#record-detail", "check": "attribute", "attribute": "data-record-id", "sameAs": "selected" }
      ]
    }]
  }
}
```

- `click` 点击控件，`fill` 填文本，`select` 选择原生下拉项。文本附件用 `attach` 提供虚构的 `name` 和 `value`。选择器须定位本画面中唯一的元素。
- `expect` 用 `text`、`value`、`attribute`、`visible` 或 `enabled` 核对页面结果。恢复操作先用 `remember` 读取已完成的状态，再用 `sameAs` 核对保留情况。界面能打开的各种输入方式都要能独立到达结果。
- `media-playing` 检查实际媒体在播放，`audio-playing` 还检查音轨已解码、可听。嵌入的媒体可使用 `data:` 或 `blob:`。内嵌原型使用 CDS 的同一沙箱策略，浏览器级全屏由 CDS 的大屏入口提供。在内嵌交互中请求不受支持的能力时，回执标明宿主限制。
- CDS 对发布的固定版本执行步骤。原型自检和平台交接回执在页面各有入口。截图、说明和预期可随包提交，交接结论由服务端按实际运行写入。
- 读取本版用 `cdscli design handoff <稿件> --version <版号>` 或 `cds_design_read {view:"handoff",id,version}`。机器忙没跑完的场景（`unavailable`）不算稿件失败，CDS 按 `retryAt` 自己重试，通过的场景沿用。`failed` 是换了沙箱再跑、同一步又失败，在同一稿件续版。重试用完后可带 `--run` 或调 `cds_design_acceptance {type:"handoff.check",designId,version,requestId}`。
- HTTP 检查请求发往 `/api/projects/<项目>/design/handoff/check`。设计发布凭据可重跑自己发布的版本，项目成员按现有项目授权操作。
- 实现方从已登记基线开始，按真实入口和同一提交走验收。验收页的「全部验收项」列出本版声明，画廊缩略图用于选择画面，真实截图和签收结果看对应的验收运行。

## 实施版本与升降级

1. 从稿件读取最新版本、实施基线和最近签收的已实现版本。已实现版本只由 CDS 按签收更新。历史稿还没有签收时显示未知，实际分支和提交可用于独立核对升级起点。
2. 在开始时锁定本轮目标。接入清单的 `permissions.implementation` 为 `true` 时，沿用现有项目凭据执行 `cdscli --workspace-credential design start-upgrade <稿件> --version <目标> --expected-baseline <当前基线>`。其他项目可由有权成员加 `--as-user <账号>` 执行。基线缺失时 `--expected-baseline` 传 `0`。`--version` 省略时由服务端读取当前目标或最新版本。新稿发布后，本轮继续使用已锁定的版本。
3. 调 MCP `cds_design_read`，传 `{"view":"diff","id":"<稿件>","fromVersion":11,"toVersion":17}`，或运行 `cdscli design diff <稿件> --from 11 --to 17`。CDS 用两端清单计算画面、验收项和交付文件的新增、删除和改动。调换两端即可核对回退。稿件附源码差异时，从固定目标版读取对应目录，再在实际起点核对能否应用。
4. 进行中明确改版时，在交付页选定新版并点「改为实施」，或执行 `cdscli --workspace-credential design switch-upgrade <稿件> --version <目标版>`。CLI 读取当前轮次，CDS 核对新版的交接检查，一次记录旧轮次接续和新目标。旧验收继续挂在原版，已实现版在签收时更新。选择历史版需填理由，CLI 加 `--reason <原因>`。单独结束当前轮次用 `design cancel-upgrade <稿件> --upgrade <编号> --reason <原因>`。已有实施目标的日常续版仍按该目标交接。
5. `design bind <稿件> --version <目标> --file <页面绑定.json>` 绑定本轮实现画面。文件是包含 `screenId`、`path`、`readySelector` 的 JSON 数组。绑定和验收都使用固定的实施版本。有权成员签收后回读运行和已实现版本。
6. 验收主用 CDS 自身代码时，`cdscli design accept <稿件> --installed --version <目标> --commit <已部署提交>` 只创建验收运行，锁定服务端实际读取到的构建。用 `design result` 回读运行、提交和入口后再取证。PR 预览沿用 `--pr`，两种入口分别选择。

`design freeze <稿件> <版号> --expected-baseline <当前基线>` 确认实施基线，`design unfreeze <稿件> <当前基线>` 撤回。MCP 用 `cds_design_acceptance` 提交 `design.freeze`、`design.unfreeze`、`implementation.start`、`implementation.switch`、`implementation.cancel` 或 `implementation.bind`。定基线和开始实施带 `expectedBaseline`，尚无基线时传 `null`。切换时传明确的 `version` 和读到的 `upgrade.id` 作为 `expectedUpgradeId`。同一切换重试沿用原请求编号。HTTP 写入统一走当前项目的 `/design/commands`。签收由项目成员确认。

## 发布门禁

CDS 按以下规则校验稿件。驳回回执返回规则编号。用 `intake` 里的 `versionHistory` 核对先前版本及源提交，再补齐版本登记和差异索引。修正交付内容后沿用原稿件，以最新已发布版本作为续版的 `expectedVersion`。

| 编号 | 提交条件 |
| --- | --- |
| G-01 | `design.json` 可解析，项目、标题、原型版本、日期与交付资料字段有效。 |
| G-02 | 最多 80 个画面，编号唯一，路由以 `#/` 开头，视口、主题、入口选择器与就绪选择器有效。 |
| G-03 | 最多 60 个唯一验收项，每项关联画面并写明规则和预期。测量预期含「检查：」。 |
| G-04 | 清单引用的思路、原型、自检和文档都在包内。 |
| G-05 | 自检总数和通过数与条目结果一致。未通过的条目在 `tools/gate-allow.json` 写负责人和理由。 |
| G-06 | 思路和交付说明的标题注明待发布版本，交付说明填写完整。 |
| G-07 | `versions.json` 和 `changes/index.json` 覆盖 CDS 已存历史，提交号是 CDS 记录的发布提交，差异摘要与实际清单一致。 |
| G-08 | 包中使用虚构数据，移除敏感站点、真实邮箱与凭据。 |
| G-09 | ZIP 不超过 3.8 MiB。 |
| G-10 | 本地检查正式应用壳、构建指纹和框架规则自检。 |
| G-11 | 所有新发布版本明确八种验收手段与适用理由，验收项标注维度，覆盖空缺说明原因。回执提供出错字段、规则编号和修复说明。 |
| G-12 | 本地检查：每条 `interaction: true` 的验收项都有 `handoff.cases` 覆盖，并用 CDS 同一个运行器跑通（回执 `checks/handoff.json`）。 |
| G-13 | 每个画面走过全部状态和机器，一处问题都没有（`states.mjs` 写的 `checks/states.json`）。状态是静止、悬停、聚焦、按下、选中、拖动、滚到头；机器是四种宽、深浅、减少动态、没有显卡加处理器慢四倍、手机打字。和上一版一模一样的画面沿用。 |
| G-14 | `modelOutputs` 列出由模型写的内容，每处有平常、很短、很长三种材料的真实模型样例，断言全部通过（`model-run.mjs` 写的 `checks/model/<编号>.json`）。没有模型写 `{"none": "原因"}`。没有凭据记为缺项，能发布，不能开始实施。 |

## 双向反馈

新交接反馈使用 `design feedback-assignees` 读取当前项目可接手的主体，登记时传 `feedback-create --handler-id <主体编号>`。智能体发起时用 `--confirmer-id` 指定另一位有权确认的同项目真人成员。用 `design inbox` 查看轮到当前身份处理的反馈。命令沿用已通过自检的项目授权。

向新交接反馈回复时，`design feedback-reply --message-file <回复.json>` 携带 `kind`、`lead` 和对应字段。`answer` 提供验收编号数组 `items`，`propose` 提供 `conclusion` 和 `scope`，`evidence` 提供 `runId` 和 `commit`。`--body` 写正文或补充说明。使用 `design feedback-stage --action <take|deliver|confirm|return> --expected-stage <当前状态>` 推进，交付和完结提供同一次运行的 `--run`、`--screen` 和 `--slot`。完结由提出人或指定的真人确认人操作。重试使用原请求编号。

1. 实现方先读 `intake`、固定版 `delivery` 和已有 `feedback`。用 `cds_design_feedback` 的 `feedback.create` 记录复用建议、实施做法、需求缺漏、落地约束或验收建议。提供稿件、版本、分类、标题、理由、改动依据和可核对证据。对整份稿件或特定画面都可以登记。
2. 设计方通过 `cdscli design feedback <稿件编号>`（可选择版本，仍含未关闭的旧版反馈）读同一线程，调用 `design feedback-reply` 或 MCP `feedback.reply` 回复。需要改稿时按原稿 ID 和最新稿件版本续版，再在回复的 `revision` 引用自己发布的实际版号。只需解释、确认约束或说明方案取舍时，可以直接回复。
3. 原反馈者回读新版和同一线程，按证据验证。用 `feedback.resolve` 的 `close` 或 `reopen` 加说明保留复核结果。项目管理者也可处理。发布、反馈、实际做法验收和人类签收各自按项目权限执行。重试沿用原请求编号。

同一画面有多方改动时，用[同页改动](design-loop.md#留下同页改动)在原反馈记录取舍和依据。普通回复照常使用。只有正式交接才分配下一手。

新反馈的 `body` 用 Markdown 的「## 诉求」和「## 怎么算解决」写清目标与完成标准，可以附「## 问题」。旧反馈由提出人或可访问项目的管理者在原线程补写这两个章节。页面选择「补写诉求和完成标准」，CLI 给 `design feedback-reply` 加 `--supplement`，MCP 的 `feedback.reply` 传 `supplement: true`。补写保留原正文、处理状态和回执。

### 无人值守接棒

用户不当传话人。设计方和实现方各自定时读同一条反馈线程，只在轮到自己时动手，双方一致或需要人时停下。判定由 `scripts/design/watch.mjs` 做，智能体只负责每一手的内容。

**每条回复的最后一行写下一手**，只能是这四种之一：

- `下一手：设计方`
- `下一手：实现方`
- `下一手：人（原因）`：签收、真机核验、需要人取舍时
- `下一手：无（双方一致）`：这条反馈不再需要谁做什么

**一次检查**（在稿件工作区运行，沿用已自检的项目授权）：

```
node <技能根>/cds/scripts/design/watch.mjs check --design <稿件> --side <design|impl> --feedback <反馈编号>
```

`check` 先核对指派。确认轮到另一位智能体，且稿件、控制权和反馈编号一致时，只读摘要等待。准备动手时再读本稿原文，复查指派。检查记录与认领分开保存。短暂断线时，交接查询在原时限内最多重读一次。

若网关连续返回空白 HTTP 400，CLI 会在原时限内退避重读，单次查询最多 4 次请求。只有 `check` 在开始后 10 秒内仍遇到这种空白回执，才再等 2 秒，从指派开始重查一次。丢弃旧反馈和旧收件箱，复核原身份和最新认领。遇到明确拒绝、限流或身份变化立即停止。退出码 4 表示未能核实，保留原授权和认领。写入结果不明时，按请求编号和控制权回读，禁止自动重发。

| `action` | 做什么 |
| --- | --- |
| `act` | 有 `controlId` 时按[正式指派流程](#从稿件链接接续)核对角色和线程，先 `pickup` 并回读。旧线程仅在已有执行授权时使用 `claim --expect <预计时长>`，完成后回复并 `release --next <下一手>`。带 `unclear` 时先读，确实无需动作就 `release --skip` |
| `busy` | 自己这一边已有会话在做这一手。什么也不做 |
| `wait` | 连同 `next` 和 `deployment` 看。主站换版后保留持有人。实现方补查变化项，设计方独立复验。未指派时只提示建议。历史留言不能分配执行权或触发新一轮 |
| `human` | 明确需要人签收、取舍、真机核验或处理本人名下的交接时，向当事人简述要决定的事，停止 |
| `stop` | 双方一致或反馈已关闭。停止 |

**等其他智能体接收时**，`needsAttention` 表示超时或需要核对。读取 `controlState`、`controlId` 和原反馈，保留原指派。未定位反馈时先重读完整编号。禁止仅因超时改交、代接或要求用户转话。已有授权允许提醒时，同一控制编号只在原线程提醒一次。旧线程达到每日轮次上限后按 `retryAt` 等到下一个 UTC 日，再重新核对。

**长任务**：实现常常超过 2 小时。`claim --expect 3h` 声明预计时长，做的过程中每完成一步（构建、测量、部署、取证）跑一次 `beat` 续心跳。认领在声明时长内一直有效，超时后只要 45 分钟内续过心跳也有效。所以定时检查只会看到 `busy`，不会再开第二个会话。会话中断、超过声明时长又 45 分钟没有心跳时，下一次检查可以重新认领。

**怎么循环**：一个会话按「检查 → 轮到就做完 → 再等」自己排下一次检查（Claude Code 用 `/loop` 自定节奏；其他智能体用各自的定时或自动化），做完这一手才排下一次，不会和自己重叠。也可以用系统定时任务每 20–30 分钟起一次检查，重叠由认领挡住。等待间隔 20–30 分钟即可。

**不做的事**：签收、删除、公开发布、改用户的设置。这些写成 `下一手：人（原因）` 留给用户。

服务端有交接字段（`stage`、`handler`）的新反馈，`check` 直接看 `design inbox`：出现在收件箱里就是轮到自己，不看回复里的「下一手」。

针对交付文件提反馈时，从该版本的 `delivery.files` 读取完整 `path`，用 `feedback.create` 的 `filePath` 关联。服务端核对文件属于所选稿件版本。

需要提交对照图时，用 `feedback.attach` 提供原稿 ID、反馈 ID、图片说明、请求编号与工作区内 `imagePath`。CLI 用 `cdscli design attach-evidence <designId> --feedback-id <feedbackId> --title <说明> --file <图片.png>`。要标明截图来源时，加 `--version`、`--screen`、`--slot`，对应 MCP 的 `version`、`screenId`、`slot`。回读 `attachments` 核对回执、版本和截图。已授权成员可查看交付页或读取 `GET /api/projects/:projectId/design/artifacts/:artifactId`。每张 PNG 上限 1.5 MiB。逐规则的验收结论仍由做法验收记录。

正文走 `POST /api/projects/:projectId/design/feedback`，PNG 走 `POST /api/projects/:projectId/design/feedback/attachments`。固定版本资料可用 `GET /api/projects/:projectId/design/artifacts/:artifactId?view=text` 分段读取。

## 逐画面对照

采用 `evidenceProtocol: "program-v1"` 的稿件，先锁定主用 CDS 的实现提交与实施基线。画面声明实现地址，稿件随包提交 `src/fixtures.ts` 和 `src/data-design.ts`。程序在隔离浏览器中读稿件演示数据，用同一数据运行原型和该提交的真实页面。

- `design.json` 有 `src/` 时要写 `"source": "src"`：CDS 按声明的目录算源码差异，不写时本地和服务端算出的差异摘要对不上（G-07 拒绝）。`demoData` 写成 `{ files, sha256, note }`。
- 当前版本带 `demoData` 时，CDS 按声明顺序读取两份源码，将 CRLF 规范为 LF 后拼接验证 SHA-256。逐画面的图证与规则格由服务写入实际数据集、提交和取证来源。更高版本继承数据集校验要求。
- `goals` 可关联本版验收项，也可引用另一个交付入口。总览对每个目标计算结论。实现者从本版交付资料中的「交接清单」进入，按稿件的验收项编号回写反馈。
- 实现方运行 `cdscli design capture <稿件> --run <运行> --screen <画面> --slot <视口-主题>`。MCP 对应 `cds_design_acceptance` 的 `acceptance.capture`。
- 稿件作者或受邀评审人用同一个画面和视口运行 `cdscli design recheck`。MCP 对应 `acceptance.recheck`。设计发布授权可复验自己的稿件。用 `design result` 回读程序取证和复验状态。
- 独立复验有差异时保留记录，重新创建验收运行。程序尚未覆盖的规则保留待验证，通过评审线程提供具体缺项和复现条件。

以下上传和回填命令供沿用旧证据契约的稿件使用。

稿件附 `设计文档/视觉验收标准.md` 时，实施基线的签收需要所有声明画面的同视口、同主题对照通过。进入稿件「验收 → 逐画面对照」，先看缺图和有问题的行。约定同一状态和数据规模，逐个指出页头、标签、主体、浮层、底部。写对齐误差和溢出等实测数值。标出每个差异及其设计依据。单独一句「一致」按缺证据处理。

1. 从 `cdscli design result <稿件编号>` 或 `cds_design_read` 的 `run` 读取实际运行与提交。确认画面绑定、预览、视口和主题。
2. 用 `cdscli design visual <稿件编号> --run <运行编号> --commit <提交> --screen <画面> --slot <视口-主题> --file <检查.json>` 记录一行。MCP 调用 `cds_design_acceptance` 的 `acceptance.visual`。检查文件以 V-01 至 V-10 为键，每项提供 `status`（`passed`、`failed` 或 `missing`）和 `evidence`。可分次提交同一组截图的检查。
3. 实拍用 `--implementation <实现图.png> --path <预览内绑定地址>`，或 MCP 的 `imagePath` 和 `measured`（宽高、主题、相对路径）。未随稿发布的对照图可用 `--reference <对照图.png>` 或 `referenceImagePath` 补交。桌面用 1280×800，手机用 375×812，每张 PNG 不超过 1.5 MiB。符合相同条件的稿件验收项实拍可复用。换图后重新检查。
4. 回读 `run.visual[画面/视口-主题]`，查两张图及 V-01 至 V-10。补交审核证据使用有验收写权限的项目凭据，单独的设计发布和反馈授权仍用于原有设计流程。重试沿用同一请求编号和内容。签收由有写权限的项目成员确认。

## 按手段验收

所有稿件在「验收」都可打开 MECE 覆盖、对照图、视觉、历史易错、流程、人工、冒烟和验收债务。可用 `check=mece`、`compare`、`visual`、`regress`、`flow`、`human`、`smoke`、`debt` 链接到具体手段。历史版本缺计划时提示待配置，仍可查看本版的规则和运行记录。

首稿和续版发布前回读接入清单的 `acceptancePolicy`，在 `design.json.acceptancePlan` 为全部八种手段填写 `applicable`。不适用或计划停用时注明 `reason`。MECE 必须启用，有画面时启用对照图和视觉，有人工项时启用人工，有交互规则时启用流程。按稿件的实际风险说明其他手段的取舍。

每条验收项用 `dimension` 指定一个覆盖维度。CDS 从规则归集六个维度，缺少规则的维度在 `risks` 中填写 `dimension`、实际风险 `risk` 和不适用的 `reason`。引用规则时使用同一维度的规则编号。脚手架把无法依据现有规则判断的 `applicable` 留给设计方确认。发布只校验计划和规则，正式运行的结果以独立回读的证据为准。旧稿续版时按回执补齐，已受理的原请求仍按原回执重放。

1. **覆盖与取证**。先回读当前运行和真实提交。用 `risk-matrix` 检查六维度，用适用手段对应技能走完整场景。对照图需要同条件双图和 V-01 对照结果，视觉需要当前实拍和 V-01 至 V-10 的结果。可分别登记适用性。人工核对继续写入稿件验收格。
2. **流程和冒烟**。用 `cdscli design flow <稿件> --run <运行> --commit <提交> --file <记录.json>`，冒烟改用 `design smoke`。MCP 用 `cds_design_acceptance` 的 `acceptance.flow` 或 `acceptance.smoke`。每次写一条稳定 `id`，同运行同编号更新原记录，重试沿用原请求编号。
3. **输入与回读**。流程提供 `id`、`title`、`dimension`、`role`、`steps`，每步写 `action`、`expected`、`actual`、`status`。冒烟提供 `id`、`title`、`dimension`、`target`（`page` 或 `api`）、`path`、`expected`、`actual`、`status`。状态使用 `passed`、`failed`、`missing`。路径为预览内相对地址。用 `design result` 或 MCP 的 `run` 回读 `flows`、`smoke` 和 `visual`。
4. **签收**。手段的结果根据这次运行回填的证据汇总，空结果按缺证据。适用手段需通过，验收债务单列。项目成员在页面确认，运行需对应当前实施基线的预览提交。

有审批权的成员可在验收页停用一种手段，填写理由后确认。CLI 使用 `cdscli design disable-method <稿件> --version <当前基线> --method <编号> --reason <原因> --as-user <成员>`，恢复时使用 `enable-method` 并省略理由。原有证据保留，恢复后继续参加计算。MCP `delivery` 可回读当前稿件版本的 `methodSettings`，已签收运行保留自己的记录。

`design.json` 可定义 `demo`（按顺序填写 `screen`、`title` 和可选 `tip`），并用 `videos` 声明验收页的包内 MP4 及章节。章节按秒数递增，每个验收手段使用一个章节。配置了隔离截图浏览器的实例会在私有发布后为缺少参考图的画面自动截图。持续缺图时，先核对画面入口动作，再补同视口、同主题的参考图。

客观验收还支持从同一项目回填覆盖风险和历史易错：

- `design coverage <稿件> --run <运行> --commit <提交> --file <记录.json>`，对应 MCP `acceptance.coverage`。填写 `dimension`、`risk` 和 `ruleIds`，用当前版验收项覆盖具体风险。该维度不适用时，请有权成员填 `reason` 与空数组 `ruleIds`。
- `design known-create <稿件> --file <记录.json>`，对应 MCP `known.create`。填写 `problem`、`how`、`check`、`screenIds` 和 `sources`。空 `screenIds` 作用于整份稿件。每个来源写 `kind`、`ref`、`count`，来源类别可用 `defect`、`ticket`、`feedback`。通过 MCP 的 `design` 查看登记后的 `knownIssues`。
- `design regress <稿件> --run <运行> --commit <提交> --file <记录.json>`，对应 MCP `acceptance.regress`。填写历史易错的 `issueId`、本轮 `status` 与实际 `evidence`。`status` 使用 `passed`、`failed`、`missing`。

## 固定框架版本

使用 `cdscli design scaffold --framework <框架ID> --framework-version <版本> --dir <新目录> --title <稿件名>` 复用该版规范。框架初衷可随稿件的 `spec/charter.json` 一并提交，或在框架导入时提供同样的 `charter` 对象。字段包括 `status`、`intent`、`problems`、`nonGoals`、`scope` 和 `owner`。可附示意稿 `example`、规则来源 `ruleSources` 和模块差异 `moduleDiffs`。

首稿脚手架生成 V1 的清单、交付说明和空版本索引。框架的候选检查保留为未验证。出稿时在 `design.json` 按画面写入规则和预期，并用实际自检更新 `checks/result.json`。直接提交脚手架会被 G-05 驳回。已有脚本需要读取原脚手架结构时，可用 `--legacy-template` 生成历史格式。

从实施基线提取时，先用 `cdscli design extract <稿件ID> --into <框架ID>` 查看候选。采用时把预览里的 `sourceVersion` 传给 `--version`，把 `expectedVersion` 传给 `--expected-version`，并指定要采用的 `--apply` 项。目标框架在用时，用 `--resolve rules=keep` 或 `--resolve tokens=adopt` 逐项确认。

## 按正式宿主预览

`cdscli design preview --dir <稿件目录> --screen <画面编号> --theme dark` 在环回端口打印预览地址。打开地址即可检查就绪状态，控制台和终端同时显示错误摘要。命令只读取稿件目录中的入口，不需要登录。桌面与手机版依照画面声明分别使用 1280×800 和 375×812。

正式画布和本机预览都以 `sandbox="allow-scripts"` 和相同的响应头 CSP 运行原型。原型使用不透明源，不能访问父页、网络接口、浏览器存储或外部资源。子画面用内联 `srcdoc`，把状态存到原型内存中；图片和字体按响应头允许的类型内联。需要自动进入的画面在 `design.json` 声明 `entryActions` 和唯一可见的 `entryReadySelector`，默认等待 8000 毫秒，可为单屏在 `entryTimeoutMs` 指定 500–15000 毫秒。提交前逐项检查两种主题、375 真机宽度以及 Windows 100%、125%、150% 等效视口，并保留对照证据。

## 从系统和模块接入

先读同一项目的 `cdscli design intake` 或 MCP `cds_design_read` 的 `intake`。使用 `systems[].modules` 选择系统和模块。交接需求与原稿会附上 `scope`，已有的 `designKey`、稿件编号和来源路径仍可继续用。若 `design.json` 声明归属，可填 `scope: {"systemId":"<系统>","moduleId":"<模块>","related":[{"systemId":"<系统>","moduleId":"<受影响模块>"}]}`。服务端会校验所有归属在当前项目登记。同一稿件的续版沿用主归属，需调整时由项目管理者先登记变更。

稿件未指定框架时沿用原稿框架；新稿依次查模块和系统的默认框架，使用 `intake.frameworks[].adoptedVersion` 对应的可用版本并在发布时锁定。设计方先读该版框架的范围、示意稿和源码，属于模块的局部差异写在已有稿件反馈或接入需求线程。

首稿可以先用 `cdscli design brief-claim <接入标识> --expected-version <计划版号>` 认领，也可调用 MCP 的 `brief.claim`。接入清单回读实际出稿人，写作权限沿用现有项目授权。原出稿人和项目管理者可在未发布首稿时用 `design brief-release` 或 `brief.release` 交回。需要澄清的事项继续回复同一个需求线程。

## 验收检查项

发布新稿后回读默认方式和检查项数。客观验收稿件默认启用分方式逐项检查工作台：按 `acceptancePlan` 适用的冒烟（未单独声明 `demo` 时默认覆盖 `screens` 全部画面）、对照图、视觉、流程、历史易错、人工（存在人工规则时）和 MECE 覆盖自动开启并生成检查项，无需在 `design.json` 重复手写 `ways` 申明。仅在某一方式确不适用或本轮暂停时，才通过 `acceptancePlan` 或 `waysOff` 显式写明理由（默认即开启，例外才申明）。项目成员也可追加自定义项目方式。实施轮次锁住检查项、方式版本、稿件版本和已部署提交。

- 在当前目标发起轮次用 `cdscli design accept <稿件> --version <版本> --scope changed --installed`。PR 预览用 `--pr <编号>`。完整重做用 `--scope all`。回读 `cdscli design result <稿件> --run <运行>` 得到 `taskId`，再读 `cdscli acceptance get <任务>`。MCP 用 `cds_design_acceptance` 的 `acceptance.start` 和 `cds_design_read` 的 `{view:"run",task:true}`。
- 用 `cdscli design answer <稿件> --run <运行>` 请求程序重放，重复的 `--item <检查项编号>` 可限定范围。等待 `task.replay.finishedAt`，再回读逐项结果。原型进入失败、运行提交已变、缺实际截图等情形按反馈归属登记。程序产出的结论来自本轮锁定阈值和测量。
- 智能体先用 `cdscli acceptance claim <任务>`。对每个断言记录观测值、证据和本轮提交，用 `cdscli acceptance result <任务> --case '<方式/检查项编号>' --file <证据.json>` 提交，再用 `complete` 或 `release`。证据文件只含 `submissionId` 和 `evidence`。证据项含 `assertionId`、`kind`、`caption`、`commit`，按检查项声明附 `text`、`value` 或截图 `url` 与 `marks`。圈注使用 0 到 1 的 `{x,y,w,h}`。分数由 CDS 计算。人工判定由不同身份提交理由。
- 用 `design judge`、`design return-question`、`design reask` 和 `design versus` 处理判定、退回、重新查与根据实拍切换对照源。命令需要运行和检查项编号。理由用 `--reason`，切换来源用 `--versus design|last|production`。
- 对照检查先看布局和可读性。裁切、遮挡或文字对比度不足等缺陷会直接判为没通过。程序用稿件显式声明的通用探针测量，或执行同画面、同主题、关联该规则的交接场景。只有同条件双图、仍需独立确认条款，或像素差超过 1% 时，这项进入等人看。独立评审看两张图和画面要求，写明接受或拒绝的理由。已接受的程序实拍可作为之后同条件的对照。已有图证和判定在对应历史轮次可读。
- 新轮次的冒烟检查按实际取证浏览器锁定时限，隔离环境 6 秒，普通浏览器 3 秒。主要内容未加载或实现页面脚本报错时，程序登记失败。页面就绪超时用程序记录，成功进入的画面用当前轮次的程序取证。
- 用 `design enable-method|disable-method <稿件> --version <实施版> --method <方式>` 设置下一轮。停用加 `--reason`。添加一项检查用 `design question <稿件> --version <实施版> --method smoke|flow|regress --file <检查项.json>`，提供 `title`、`path`、`action` 和 `expected`。已锁定的检查项保持原样。
- 从项目的「设计 → 验收方式」或 MCP `{view:"ways"}` 读方式和判法。项目方式、判法用 `cdscli acceptance publish --file <模板.json>` 登记，可在同模板传 `templateId` 和 `expectedVersion` 续版。模板可含 `designWay`（`id,name,ask,what,how,pass,who,make,types,skills,standard,on`）和 `judgeTypes`（`id,name,skill,evidence,description`）。`evidence` 选择 `equal`、`number` 或 `review`。技能提交结构化实际证据，CDS 依照锁定的预期或范围判定。用例沿用验收中心的 `cases`，每个断言声明 `type`，以及对应的 `expected` 或 `standard.min/max`。维护人由会话身份记入。

在验收方式的「加一项检查」里可直接选择画面、操作和预期结果，也可复用已有交接场景。通过 CLI 或 MCP 追加时带 `scenarioId` 和关联的 `ruleId`。需要新步骤时带 `screenId`、`ruleId` 和同交接场景格式的 `steps`。文字、值或属性的 `expected` 会作为最后一步实测预期，其他检查使用步骤声明的结果。程序在当版原型上试查通过后才保存。实际重放使用同一部署的隔离环境，遇到无法隔离执行的业务写入时保留待查，并返回处理原因。

人工检查可以圈注本轮的 CDS 程序实拍，`url` 使用项目内的 `/api/projects/<项目>/design/artifacts/<图证>`。跨版时，CDS 核对检查项、框架和同条件新图。前一轮有独立判定且原圈注对应同一张程序图，才沿用判定并引用本轮实拍。真机等独立证据继续按检查项要求提供。

MECE 风险可以通过 `ruleIds` 关联稿件验收项，或通过 `covers` 关联检查项编号。程序核对本轮锁定的检查项。尚无覆盖时用 `covers: []` 明确标记，验收中会显示缺口。

## 反馈处理步骤

`design inbox` 带回轮到当前身份的反馈及步骤编号。有步骤编号的条目先用 `design turn-start <稿件> --feedback-id <反馈> --turn <步骤>` 开始，接手时附一句 `--body`。处理后用 `design turn-finish`，附同一步骤编号、`--action` 和一句 `--body`。交付和复验附运行、画面和视口主题。退回或改交给出未满足的验收项 `--rule`。在原步原样重试时复用请求编号。项目确认人可以用 `design turn-assign` 给旧反馈补上交接人。

## 从稿件链接接续

在原工作区执行 `node <技能根>/cds/scripts/design/resume.mjs '<完整链接>'`。仅做读取。需要让同仓库的新工作区沿用读取入口时，在原授权工作区加一次 `--remember-reader`。本机 Git 元数据只记同站点、同项目的工作区路径。新工作区自己的绑定优先。写入始终在本人原授权工作区进行。

1. 分开报告链接版、最新版、实施目标和已实现版。按当前 `actor.kind` 区分人、设计智能体和实现智能体。角色与任务不一致时可以查资料，不替其他身份确认。读不到时说清缺口，历史副本不能作现场回执。
2. 用交付清单和原反馈核对意图、未决项、已保留的实现改进及证据缺口。按需求里的 `cdscli --workspace-credential design board pull <画板> --handoff <快照序号> --out <文件.json>` 取当时选定的源码、说明与完整微调。最新画板只用于比对。换胜出方案延续原需求，只有明确独立的能力才另立标识。
3. 核对稿件固定的框架版本和系统当前采用的版本。复用真实壳、导航、令牌和组件。改正误触、截断、读不清和错误归属，用同数据的桌面、手机实际界面验证。说明保留与修正的依据。
4. 已授权的执行会话运行 `node <技能根>/cds/scripts/design/watch.mjs pickup --side <design|impl> --design <稿件> --feedback <完整反馈编号> --expect 90m --wait 20m`。无人持有时，由设计智能体在原反馈发起交接，交给可接收的实现智能体。没有真实指派不自行接收，不把派工推给项目负责人。收到正式指派即接收。只有 `accepted` 可启动这一手。按回读的 `next` 和 `deployment` 工作。部署已变时，原轮仅供追溯，设计方将取证交回实现方，实现方按当前目标仅重查变化项。部署无法核实时保留原轮，先核对入口和提交。已经接收时不要重复领取。等待只存在于当前进程，退出后由执行宿主重新调用。没有运行中的执行器时继续显示等收到。未被派给本人、收到冲突或旧会话未结束时先读控制记录。
5. 实现方核对目标和提交，完成代码与程序取证。在原稿交付反馈列出可保留的业务改动、原因、差异、提交、运行、耗时、证据和待复验项。设计方在续版前逐项吸收或说明保留分歧。设计方独立检查，未通过仍回原线程，真实签收按项目规则办理。
6. 已收到的一手完成后先回复，末行单独写 `下一手：设计方` 或 `下一手：实现方`。执行 `node <技能根>/cds/scripts/design/watch.mjs pass --side <design|impl> --design <稿件> --feedback <完整反馈编号> --control-id <当前编号> --note '<要做的事>'`。默认交回原对方角色，首次指定用 `--to` 传正式名单里的对应智能体编号。回读 `given` 时本地认领已释放。对方的 `received` 单列，不能把交出当作已收到。结果不明时先重新读取，禁止重复交人。

## 控制权：谁在做，收到没有

一份稿件同一时间只有一个人拿着控制权。交出之后，对方点了收到才算开始；没收到之前，CDS 一直显示「等对方收到」。状态由 CDS 计算，智能体不自己填。

| 动作 | 命令 |
|---|---|
| 看现在在谁手上、停没停、到哪一步了 | `cdscli design control [稿件]` |
| 收到，开始做 | `cdscli design control-accept <稿件>`。做什么默认用对方交代的，预计默认 2 小时（人 2 天），要改用 `--doing "改记录页" --expect 3h`。对应一条反馈时加 `--feedback-id`，会同时开始处理它 |
| 续上（长任务每完成一步） | `cdscli design control-beat <稿件>` |
| 时间不够，再要 1 小时 | `cdscli design control-extend <稿件>` |
| 交给下一个人 | `cdscli design control-give <稿件> --to <接手人编号> --note "请复验"`，编号从 `design feedback-assignees` 回读 |
| 做完，不再交出 | `cdscli design control-finish <稿件>`，可加 `--note "记录页改完"` |
| 收回 | `cdscli design control-reclaim <稿件> --note "原因" [--to <改交给谁>]` |

- 预计用时已过，而且 45 分钟没有续上也没有任何写入，显示「可能停了」。只读查询不算动静。
- 拿着控制权的一方之外，其他智能体不能发布或修改这份稿件。读取和反馈往来不受影响，项目成员不受影响。从来没有人交接过的稿件照旧。
- 交出的人和项目负责人可以收回，要写原因，默认先回到自己手上。交出的是智能体时，只能撤回对方还没收到的，或收回已经停了的；对方正在做时由交出的人或项目负责人收回。
- 「交给谁」优先显示项目成员与近 14 天成功写入或报到的设计、实现智能体。其他有效接手人放在「更多」。CLI 用 `design feedback-assignees` 回读接手人的编号。交接后以服务端回执和对方的「收到」状态为准。
- 单份稿件的 `shipping` 给出实施版本、PR、验收、合并和上线。查看 `deployments` 核对 PR 影响的每个应用。CDS 使用自己的主站构建，其他应用使用各自的正式部署证据。所有受影响应用都包含合并提交时才设置 `live.done` 为真。缺少证据时界面显示「没查到」。`mergeState` 为 `unknown` 时等待合并回读。
- 命令返回控制权已被收回或已换手时，立即停下，不要换编号重试。
- 会话标识存在工作区 `.cds/design-control.json`，不进版本库。同一把 Key 在另一个工作区不能接着写。
