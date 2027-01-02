# 设计闭环（`/cds 改 xx 模块的设计`）

本流程用于用户明确委托的 CDS 设计交付，入口为 `cds-design` 或 `/cds` 的设计菜单。仅征求建议、查看草稿或普通页面修复时不执行发布流程。沿用目标系统设计规范。

**交付物是 CDS 上的稿件地址**。获准出具正式 CDS 稿件时核对设计发布权限，按接入流程办理，不以本地 HTML 代替。发布之前不改正式代码。只有同时受托实现时才按本稿 `交接清单.md` 实施。

**交接在 CDS 完成。** 从原需求、评论与清单读取背景。按委托范围写回实施反馈和验收结果，用户决定产品取舍和必要签收。

**先区分自由画板与正式设计稿**：
- **Demo 与前端探索优先使用项目草稿（`BRD-*`）**。项目和同仓联合项目成员按现有规则共享草稿。已有项目凭据时可用 `cdscli design board` 或草稿 MCP。只有初始实例 Key 时按[单份草稿接入](auth.md#单份草稿接入)从 CLI 发起，无需申请 `design-publish`。
- **方向定稿 / 锁定实施基线 / 7 种客观验收 → 发布正式设计稿（`DSN-*`，需 `design-publish` 权限）**：发布之前不改正式代码；没有设计发布授权时先申请 `design-publish` 授权。用户同时要求实现时，先完成设计确认，再按本稿的 `交接清单.md` 实现（第六节）。

**交接在 CDS 完成。** 从原需求、评论和交接清单读取背景。将实施反馈和验收结果写回原线程。用户说明任务、确认产品取舍，必要时完成独立复核与签收。

## 零、Demo 与前端探索（按主题使用项目草稿）

新人或任意已按普通项目接入（`setup-check` 通过）的智能体，收到「帮我设计一个 XX 的 Demo」「做一个 XX 的交互原型」「给两个前端方向对比」时（**无需用户提到「画板」，也无需申请 `design-publish` 权限**），直接用现有项目凭据执行以下四步闭环：

```bash
CLI="python3 <技能根>/cds/cli/cdscli.py"

# 1. 查询当前项目可用设计框架（FW-CDS-UI / FW-MAP-ADMIN / FW-LLMGW / FW-FIELD-MOBILE）
$CLI design board frameworks --project <项目 ID>

# 2. 拉取权威框架外壳与官方品牌图标 HTML 起始模板（严禁手捏品牌图标或暗色硬编码）
$CLI design board template --project <项目 ID> --framework FW-CDS-UI --title "<Demo 标题>" --out /tmp/demo-1a.html

# 3. 基于模板编写 1 张基准 + 1~3 张对比方向 HTML 后，逐张跑 9 道框架合规门禁（零告警通过）
$CLI design board validate --project <项目 ID> --framework FW-CDS-UI --file /tmp/demo-1a.html --strict

# 4. 新建项目草稿并推入画框与版本标记，文件夹只选已有目录；若为新旧对照优化，务必附带 --compare-group / --compare-role / --compare-label 自动激活顶栏一键卷帘滑动针对比
#    【同尺度同视口建议】同组 before 与 after 应保持相同 width×height、相同取景范围（同为整页或同为局部特写）与基准字号，避免原始稿给放大局部而新稿给全屏导致卷帘划过时产生错愕感。
$CLI design board create --project <项目 ID> --title "<Demo 标题>" --layout grid --empty
$CLI design board put-frame <BRD-XXXX> --project <项目 ID> --code 01-home-before --title "首页现状" --file /tmp/01-home-before.html \
  --width 1440 --height 900 --compare-group home --compare-role before --compare-label "首页首屏 · 去横线对比"
$CLI design board put-frame <BRD-XXXX> --project <项目 ID> --code 02-home-after --title "首页改造后" --file /tmp/02-home-after.html \
  --width 1440 --height 900 --compare-group home --compare-role after --compare-label "首页首屏 · 去横线对比" \
  --definition "这块屏幕解决什么" --approach "核心交互做法" --tradeoff "取舍与边界" \
  --tag-version "V1 基准初稿"

# 5. 查看历史版本、基于指定版本续改提交或手动回滚
$CLI design board versions <BRD-XXXX> --project <项目 ID>
$CLI design board show <BRD-XXXX> --project <项目 ID> --version 1
$CLI design board put-frame <BRD-XXXX> --project <项目 ID> --code 1a --file /tmp/demo-1a-v2.html \
  --base-version 1 --tag-version "V2 收敛版"
$CLI design board rollback <BRD-XXXX> --project <项目 ID> --version 1 --note "回退至 V1 基准对照"

# 上传与下载全链路（支持 .html / .dc.html / .zip 导入，以及 dc-html / zip / canvas / tokens / png / pdf 六格式导出）
$CLI design board put-frame <BRD-XXXX> --project <项目 ID> --file /tmp/bundle.zip
$CLI design board export <BRD-XXXX> --project <项目 ID> --format zip --out /tmp/board-export.zip
```

### 多人续改同一画框

1. 修改前用 `$CLI design board show <BRD-XXXX>` 或 MCP `cds_board_get` 读取正文与 `revision`，保留起点。核对画框 ID、代号、最近的便签、批注和同页已上线改动。
2. 在已读版本上合并自己的改动。只改一屏就提交这一屏，用 `$CLI design board put-frame <BRD-XXXX> --code 1a --file <合并后的文件> --expected-revision <起点修订号>`，或给 `cds_board_put_frame` 传 `expectedRevision`。用 `cds_board_put_note` 更新已有便签、连线时也传原修订号。独立新增画框或便签可省略。写完回读确认原改动和本次修改都保留。
3. 网络中断时复用原请求编号和原参数。遇到 `board_revision_conflict`、`board_revision_required` 或 `board_frame_conflict` 时，比较起点、线上现版与本地修改。自动合并互不影响的内容，重新验证并提交。不可只换修订号强推。若同一处意图冲突，保留双方原始内容，在原反馈说明分歧再请设计方决定。
4. 新导出的同板 `.dc.html` 和 ZIP 自带修订号。离线期间画板有更新时，从最新导出合入离线增量。旧包缺原修订号时先核对历史，无法确认就导入个人副本比对。正式稿续版仍须核对原稿版本和来源提交。

交付给用户时直接附上全屏无遮挡画板深链：`<CDS 地址>/design?project=<项目 ID>&board=<BRD-XXXX>`（需要免密外发审阅时运行 `$CLI design board share <BRD-XXXX>`，需要团队共享时运行 `$CLI design board visibility <BRD-XXXX> --set team`）。

## 一、找到稿件

1. 自检授权：`cdscli setup-check --host <CDS 地址> --project <项目 ID> --design-access publish`。缺少权限时按 [CDS 设计接入](design-intake.md) 发起申请，等系统管理员批准。不复制、不打印凭据。
2. 读接入清单：MCP `cds_design_read {view:"intake"}`，或 `cdscli design intake`。每份稿件有 `designKey`（`<模块>/<稿件>`）、最新版本、来源目录和能否续版。
3. 按用户说的模块匹配 `designKey` 或标题：
   - 匹配到一份：同稿续版，基于最新版本修改。
   - 匹配到多份：列出候选，问一次。
   - 没有匹配：新建稿件，`cdscli design scaffold --framework <框架编号> --dir design/<目录> --title "<标题>"`，`designKey` 用 `<模块>/<稿件>`。
4. 本地没有稿件目录时，从 CDS 下载最新版归档，解到 `design/<目录>`，核对版本与工作区差异，仅在获准提交时记录起点。

## 二、从 CDS 读上下文

动笔前读完下面几项，用户没说的不靠猜：

| 读什么 | 命令 | 用来做什么 |
| --- | --- | --- |
| 未关闭的评论 | `cdscli design comments <稿件编号> --open` | 本版要回应的意见，发布时用 `--resolves` 关闭 |
| 实施反馈 | MCP `cds_design_read {view:"feedback", id}` 或 `cdscli --workspace-credential design feedback <稿件>` | 读原稿所有版本的业务变化，包括已结案的反馈和设计复验记录 |
| 原型交接检查 | `cdscli design handoff <稿件编号> --version <版号>` | 当前版本是否可以开始实施、失败在哪一步 |
| 验收结果 | `cdscli design result <稿件编号>` | 哪些验收项没过、挡住了什么 |
| 实施基线和已实现版本 | MCP `cds_design_read {view:"design", id}` | 决定 `changes/` 要附完整源码差异的起点 |
| 交付资料 | MCP `cds_design_read {view:"delivery", id}` | 上一版的思路、交付说明和验收缺项 |

### 同页协作

1. 设计方按稳定的稿件、画面编号和区域读最新反馈、已有实现和在途修改。文字、截图或提交链接都可以，先在原线程归纳「区域 / 来源版本或提交 / 要保留的行为 / 本轮改动 / 联合验证」。一页可以同时有多位贡献者，保留各自的来源和原话。
2. 续稿用 `release.mjs sync --workspace-credential --dir <稿件目录>` 预览，再用同一命令加 `--merge`。以本地上次实际合入的版本为起点做三方合并。新工作区可能只有版本登记，没有旧版 Git 对象。查看预览的 `restored`，核对来源和文件摘要后合入。只补历史时不改当前稿的内容。同步时自动识别 Git 检出的 CRLF，写回已有文件沿用本地换行。保留交付包原件，不要整页转换换行或重建标签。相同位置冲突时，两边都保留。用 `cdscli --workspace-credential design delivery <稿件> --version <版号> --out <新目录>` 对照。先在独立工作区接入对方版本，再将自己保存的修改按区域补回并验证。没有产品取舍的冲突由智能体处理。
3. 实现方按授权核对真实部署、最新主线、同页改动和原稿。若正式站上已有主线未包含的功能，先保留对应提交或核实等效改动。只合入已获授权的内容，不替其他人发布在途分支。不得整页套用旧快照或用强推解决冲突。
4. 合并前和上线前再核对稿件版本、主线、正式部署与受影响区域。新增改动仅重查相关区域。即使文本不冲突，也要在同一页面测试双方路径，包括不同身份、手机布局和原入口返回。交付时回读实际部署，在原反馈记录结果，旧证据保留原提交。

#### 留下同页改动

- 从稿件链接接手时，先看 `continuation.coedits` 中实施目标版本最近的改动，再从 `design feedback` 回读原讨论和附图。历史留言、普通反馈、未合并的分支也要核对。没有整理过的内容仍可直接讨论。
- 设计或实现智能体可以在原反馈用 `feedback.reply` 追加一条同页记录。CLI 用 `design feedback-reply <稿件> --feedback-id <完整反馈编号> --body <原因与联合验证结果> --message-file <JSON 文件>`，或 MCP `cds_design_feedback` 的 `message`。要记录的版本与该反馈不同，使用 `--revision` 指到对应已发布版本。沿用同一请求编号重试。不要另起反馈，不需要用户填表。
- 每条记录对应一个画面和区域。共同起点 `baseVersion` 与记录版本须都有该画面。引用本稿反馈或评论的完整编号与原发言时间，按原值填入 `sources`。附图只引用本反馈这一版、这一屏的附件编号，没有可用图时省略。正文写清楚保留了什么、为什么、如何核对、还有什么没查。只记录实际观察，不据此判定验收。
- 同处冲突先记 `pending`，保留双方原话和改动。处理后沿用画面和区域名追加 `combined`（合并）、`kept`（保留）或 `replaced`（替换）。从「记录 → 同页改动」回看此前记录和原话。发言人、职责、权属及签收都由 CDS 确定。此记录不切换控制权，交接仍用原线程明确回写并正式转交。

```json
{"kind":"coedit","lead":"保留键盘返回和项目筛选。","baseVersion":2,"screenId":"overview","region":"项目入口","outcome":"combined","sources":[{"thread":"FDB-example","at":"2026-01-01T01:15:00.000Z"},{"thread":"CMT-example","at":"2026-01-01T02:00:00.000Z"}],"attachmentIds":["example-image"]}
```

## 三、出稿

**先分大小**：

| | 什么时候 | 怎么做 |
| --- | --- | --- |
| 小改 | 已有画面里改文字、数据、间距、颜色，或加一个已有样式的控件；没有新画面、新流程、新的主视觉，没有改提示词 | 直接改，跳到第四节。下面四步都免，程序只查变了的画面 |
| 大改 | 其余的 | 按顺序做下面四步 |

1. **动笔前定下五件事**，写在 `思路.md` 的「开工前定下」，一件一两行：
   - 数据：照线上真实的一份改成虚构名字，再备一份很长、很多的和一份只有一条、缺字段的；图片横竖都要有。
   - 模型：由模型写的内容列进 `modelOutputs`，提示词、三种材料和断言写进 `model/<编号>.json`，先用 `model-run.mjs` 跑通再画。**演示数据用真实模型写出来的，不用自己编的。**
   - 状态：每个画面的空、加载、出错、没权限，以及选中、拖动、滚到头各是什么样。
   - 去处：每个输入、每个选择的结果写到哪里，能不能改、能不能再来一次，关掉再回来还在不在。「选了有问题」就要有地方写是什么问题。
   - 最短的路：从入口到拿到结果最少几步，第一条要打通的就是它。
2. **重大视觉先用项目草稿让用户挑一次**：首页主视觉、新的整体风格、第一次出现的交互方式，先在 CDS 创建或续改一份**项目草稿**（`BRD-*`，项目和同仓联合项目成员按现有规则可见，只有初始实例 Key 时按[单份草稿接入](auth.md#单份草稿接入)申请），放 1 张现状基准 + 2 到 4 套能点、能拖、用真实数据与权威框架模板（`cds_framework_get_template` + `cds_framework_validate`）做出来的方案画框，每框上方配一张结构化说明便签（`定义 / 怎么做的 / 它的代价是什么`）。自己先在窄窗口、没有显卡和减少动态下都打开过，再把画板直达链接给他挑。挑定以后拍板胜出画框，不再换方向。
3. **先打通最短的那条路，再把全部能力展开为独立画面**：原型从入口走到结果，中间没有假按钮。走通了再铺开别的画面，不要先把画面都画完再接。稿件承诺或与用户对齐的每一项独立视图、关键弹窗、浮层与视口态都必须在 `screens[]` 与 `demo[]` 中展开为可由 URL 或 `entryActions` 直达的独立画面，严禁只放少数基础页而把其余界面藏在二次点击后。
4. **七种验收方式与检查项默认开启，给用户看之前自己先审完缩略图与检查项**：按 `acceptancePolicy` 填齐 `acceptancePlan`、`handoff`、`goals`、`risks` 与 `demoData` 后，七种验收方式（冒烟覆盖全部画面、对照图、视觉、流程、历史易错、人工、MECE 覆盖）及逐项检查默认自动启用，无需额外手写 `ways` 申明（仅不适用或暂停时在 `acceptancePlan` 或 `waysOff` 写明理由）。按角色和任务亲自点一遍并核对每张画面缩略图与实际打开内容一致，再跑第四节的检查，全部通过才给链接。

续版前把「记录 → 反馈和资料」中已确认的实施行为作为设计依据，原型和验收项一起沿用，交付说明引用原反馈编号。新的方案与已确认行为有冲突时，先在原线程澄清。稿件怎么分层、怎么排导航，见 [出稿与发布前自查](design-intake.md#出稿与发布前自查)。

## 四、发布（程序门禁）

```bash
node <技能根>/cds/scripts/design/release.mjs check --dir design/<目录> --full <实现所在版本> --checkout <检出>
```

1. 这一条命令查完全部规则，驳回就按编号改，改完重跑。没变的画面和没改的提示词自动沿用。不手改 `changes/`、`checks/`、`versions.json` 和 `交接清单.md`。
   - 报出来的边缘、状态和机器问题要改稿件。有意这样画的，写进 `tools/states-allow.json`，选择器要具体，写明原因。只想看几屏：`states.mjs --dir design/<目录> --only <画面> --out <截图目录>`。
   - 没有模型凭据时记为缺项：可以发布给人看，补上真实样例之前，CDS 不让开始实施。把缺的告诉用户。
2. 提交稿件目录，用 `check` 打印的命令私有发布，续版带上 `--resolves "<评论编号>=如何处理"`。
3. 登记：`release.mjs register --dir design/<目录> --commit <来源提交>`，首发后第一次带 `--design <稿件编号>`。它逐文件回读，并等 CDS 的交接检查跑完。机器忙时 CDS 自己排队重试；同一步连着失败两次才算稿件的问题，在同一稿件修正。
4. 回复实施反馈：MCP `cds_design_feedback {type:"feedback.reply", revision:<新版本>}`，正文指向 `交接清单.md`，请实现方按验收项编号逐条回复。实现方从 CDS 读到回复，不用用户转告。

## 五、告诉用户

最多五行：

- 稿件编号和新版本；
- 本版改了什么，写 2 到 3 条；
- 从实施基线到新版的净变化，引用 `changes/v<基线>-v<新版>/changes.md` 的计数；
- 门禁结果、原型自检摘要和程序交接回执；
- 需要人做的事，例如独立复核或签收。接入清单允许实施协作时，智能体可用当前项目凭据确认本轮目标。

接入清单回显 `permissions.implementation` 时，智能体可沿用项目凭据处理基线与实施目标。需要成员签收时，把原稿、版本和运行链接写在同一线程。

## 六、实现方：按交接清单实现

用户说「/cds-build 帮我实现 DSN-xxx」或「/cds 帮我实现 DSN-xxx」时，先加载 [`cds-build`](../../cds-build/SKILL.md) 并回读获准的实施目标。稿件根目录的 `交接清单.md` 由程序按目标生成，作为实施依据。

1. **读稿件**。`cds_design_read`（view=delivery）读取固定实施版本，打开 `交接清单.md`、`设计文档/目标与验收.md`。
2. **先回复，再动手**：在实施反馈线程里按清单第五节的模板，逐条回复验收项编号（接受 / 怎么做 / 何时）。没提到的编号视为没有接受；做不到的写明原因。
3. **核对实施基线**。回读固定版的交接检查、实施基线和锁定目标。接入清单允许实施协作时，沿用本项目凭据确认交办的版本和绑定真实画面。其他项目由有权评审人确认。
4. **先打通最短的一条真实路径**：真实接口、真实模型、预览地址上从入口走到结果，走通再铺开。不要分段各自验收、把真实走查留到最后。每一段做完用 `states.mjs --page <预览地址>` 查一遍画面。
5. **整份应用源码差异**：先用 `git apply --check` 对实际实现的提交做程序预检。兼容时应用发布差异。哪个文件不能直接用，在线程里逐个写文件和理由。
6. **绑定并取证**。实现方核对每个适用画面的实现地址和就绪选择器，补齐需要的绑定。用 `cdscli --workspace-credential design accept <稿件> --version <目标版> --pr <PR号> --commit <已部署提交> --start-only` 创建运行。验收主用 CDS 构建时用 `--installed` 选择来源。稿件清单中的预计地址只用于定位，运行负责核对已部署的提交。
   对照图两边用稿件指定的同一份演示数据渲染。采用程序取证的稿件用 `cdscli --workspace-credential design capture <稿件> --run <运行> --screen <画面> --slot <视口和主题>` 逐项取证。每处程序证据带三个字段：
   - `cell.dataset`：等于演示数据的摘要；
   - `cell.commit`：等于运行的提交；
   - `cell.capturedBy`：`cds`。
   历史稿按其版本的取证约定回填实拍。用 `design result <稿件> --run <运行>` 回读实际提交、画面和视口，并在「交付 → 对比」确认实拍可打开。
7. **跑验收**：`/cds 测试 跑 DSN-xxx 的验收`，逐项写结论和依据。缺部署、画面或证据时在原反馈写明对应项、处理人和下一步。
8. **请设计方复核**。如实施调整了业务行为，在原稿固定版的「记录 → 反馈和资料」按画面或验收项编号写明原约定、实际做法、原因、应保留的行为及待澄清点。附实现提交和运行编号，设计方按同一条件独立复验。
