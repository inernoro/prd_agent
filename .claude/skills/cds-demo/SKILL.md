---
name: cds-demo
description: "指向性设计草稿绘制技能（主命令 /cds-demo，好记别名：/cds-draft、/cds-draw、/cds-board、「画一下」、「画个草稿」、「在草稿里画」）。免申请 design-publish 权限，草稿随 CDS 项目权限共享（拥有项目或同仓联合项目权限即可访问与协同编辑，联合项目占一份存储即可）。一个对话只使用一份草稿（BRD-*），在草稿内通过多张「纸张」（Sheets）承载多轮演进与不同方向方案（去掉旧版本概念，一张纸就是一个草稿画布）。正式验收基线稿件（DSN-*）转用 cds-design，源码实施转用 cds-build。"
---

# 设计草稿快捷绘制（`/cds-demo` · 别名 `/cds-draft` / `/cds-draw` / 「画一下」）

本技能是**指向性的设计草稿直画入口**：不走正式设计稿（`DSN-*`）的 14 道门禁与发布审批，不改动仓库业务源码，专门让用户用一句话直接在当前 CDS 项目的设计草稿（`BRD-*`）上画界面、摆多方案对比，并通过**草稿内的「纸张」（Sheets）**完成多轮迭代。

## 好记触发词与别名

| 触发说法 | 典型口令示例 | 落点 |
| --- | --- | --- |
| **`/cds-demo`**（主命令） | `/cds-demo 画一个会员积分商城的列表与兑换弹窗` | 创建或按 `topicKey` 复用项目设计草稿（`BRD-*`） |
| **`/cds-draft`**（直指草稿） | `/cds-draft 新增一张纸画第二轮满宽监控方案` | 在同一份草稿内新增第 2 张「纸张」 |
| **`/cds-draw`**（直译「画一下」） | `/cds-draw BRD-AFAC6E 再补一屏空状态和移动端 9:16 视图` | 在指定草稿当前纸张按 `order` 顺序续画新屏 |
| **自然口语**（「画一下」「画个草稿」「在草稿上画」） | `画个草稿对比单表巡检和双栏分屏两个方案` | 自动匹配项目框架并写入项目草稿 |

## 适用边界与正反例

- **正例（立即执行本技能）**：
  - 用户要求在草稿上绘制新页面、组件样张、交互 Demo 或 2–4 个视觉方向对比；
  - 用户在当前对话中提出第 2 轮、第 3 轮修改意见（**必须在同一份草稿里新增「纸张」或更新当前纸张，严禁另建第二份 `BRD-*` 草稿**）；
  - 用户给出 `BRD-XXXX` 编号或 `/design?project=...&board=BRD-XXXX` 链接，要求加一屏、加一张纸、删多余画面或合并重复草稿；
  - 用户要求把本地 `.html` / `.dc.html` / `.zip` 或 MAP 网页托管页面导入到设计草稿。
- **反例（不走本技能）**：
  - 仅只读查询（「看看项目里有哪些草稿」）——仅运行 `cdscli design draft list --summary` 只读返回，不创建草稿；
  - 方案已拍板，需要锁定实施基线、生成 `交接清单.md` 并走客观验收闭环（`DSN-*`）——转用 [`cds-design`](../cds-design/SKILL.md)；
  - 按已定稿的 `DSN-*` 修改正式工程代码——转用 [`cds-build`](../cds-build/SKILL.md)。

## 五条硬约束（每次必守）

1. **零提权直连 · 草稿随项目走**：复用当前工作区已有的常规项目级凭据（`cdsp_`）或草稿 MCP（`/api/projects/<项目 ID>/design/boards-mcp`），**免申请 `design-publish` 权限**。草稿默认随 CDS 项目权限共享——拥有该项目（或同仓联合项目）权限的成员均自动享有查看与编辑权，联合项目共用同一存储槽位。
2. **单对话单草稿 · 以「纸张」替代版本（严禁同一主题拆出两份草稿）**：
   - **一个对话或同一个功能主题只能使用一份草稿（`BRD-*`）**！创建时必须传入稳定的 `--topic <主题代号>`（或 MCP `topicKey`），开工前先用 `cds_draft_list` / `cdscli design draft list --summary` 核对是否已有同主题草稿；
   - **一张纸就是一个草稿画布**：草稿内支持多张「纸张」（上限 24 张纸 × 每张 40 帧），已彻底去掉旧「版本」机制；
   - **同轮局部微调**：复用原 `code` 原地覆盖当前纸张上的该画框，或用 `delete-frame` 删掉多余画框；
   - **新一轮改版或新探索方向**：必须调用 MCP `cds_draft_sheet_create`（或 CLI `cdscli design draft sheet-create <BRD-ID> --title "双栏分屏方案"`）**在同一份草稿内新增一张纸张**，**严禁新建第二份 `BRD-*` 草稿，也严禁把新旧两轮画面混堆在同一张纸上**！注意：`纸张 1`、`纸张 2` 只是未命名时的系统默认名，起名时直接写业务方案名（如 `"双栏分屏"`、`"极简监控版"`），**严禁写成 `"纸张 2 · 双栏分屏"` 或 `"第 2 张 · 双栏分屏"`**。若历史误建了两份草稿，用 `cds_draft_merge` / `cdscli design draft merge <主草稿> --from <重复草稿> --delete-source` 一键无损并入为新纸张。
3. **显式规定顺序、结构化布局预设与标准画幅比例（免手算坐标也横平竖直）**：
   - **优先声明结构化布局预设（`--layout` / `defaultLayout`）**：智能体无需手算 `{ x, y }` 坐标，按场景选择标准预设即可自动整齐排好——`compare-2`（`2x2` / `2xN` 双列对比，适合前后对照或 A/B 双方案审阅）、`grid-4`（`4x4` / `4xN` 四列矩阵，适合 8–16+ 屏完整业务流全览）、`autofit`（按视口宽高比智能铺满）、`grid`（默认双排智能矩阵）、`row`（2–5 步单行线性流）；
   - 每张画框必须用 `--order 1, 2, 3...`（或 `01-`、`02-` 数字前缀代号）明确阅读次序；
   - 桌面端统一采用 `16:10` / `16:9`（推荐 `1280x800` 或 `1440x900`），移动端统一采用 **`9:16`**（推荐 `390x844` 或 `375x812`）；同张纸含桌面与移动屏时，将移动 `9:16` 画框排在桌面主流程之后成组编号；逐帧 `put-frame` 省略 `x/y` 时，后端会按既有画框实际视觉行带自动同行对齐，不会因手机长屏把上方桌面行撑开或产生阶梯错位。
4. **禁止擅自建文件夹与破坏人类手工坐标（`manualPos: true` 协作约定）**：
   - 未明确指定已有文件夹时，`--group` 一律留空（归入外层根目录），**严禁智能体擅自新增文件夹**；
   - 人类在画布上手动拖拽过的画框会在服务端持久化 `manualPos: true` 锁定；智能体增量更新该画框 HTML 时，**必须省略 `x/y`（或原样回传相同 `x/y`）**，服务端会自动原地更新 HTML 并保住人类坐标；**严禁智能体擅自改写人类摆好的坐标或触发整纸重排**。
5. **必须套用真实系统框架、项目真实 CSS 令牌与企业标识**：绘制前先调用 `cds_framework_get_template`（自动直读并注入项目真实 CSS 令牌，根节点带 `data-cds-token-source="canonical"`）获取 `FW-MAP-ADMIN` / `FW-CDS-UI` / `FW-LLMGW` / `FW-FIELD-MOBILE` 模板，严禁手捏虚假 Logo 或堆叠密集 `<hr>` 分割线。
6. **拍板后按双轨闭环防迁移跑偏**：
   - 中小规模已有页面改版或样式重构：草稿拍板冻结 `sourceAnchor` 后直接进入代码修改，并调用 `cds_draft_fidelity_check`（或实景卷帘对照）自查还原度，免做一次性 `DSN-*` 壳层二翻；
   - 大型新模块需转 `DSN-*` 正式稿时：拍板「转需求」会自动冻结 `sourceAnchor`，正式稿发布受 **G-15 源草稿保真门禁** 约束并在验收页提供「与源草稿对账」卷帘拉杆。

## 全量增删改查速查（MCP & CLI 对称）

| 对象 | 增 (Create) | 查 (Read) | 改 (Update) | 删 (Delete) |
| --- | --- | --- | --- | --- |
| **草稿 (`BRD-*`)** | `cds_draft_create` (`topicKey`) / `design draft create --topic` | `cds_draft_list`、`cds_draft_get` / `design draft list`、`show` | `cds_draft_update`、`cds_draft_merge` / `design draft update`、`merge` | `cds_draft_delete` / `design draft delete` |
| **纸张 (`Sheet`)** | `cds_draft_sheet_create` / `design draft sheet-create` | `cds_draft_sheet_list` / `design draft sheets` | `cds_draft_sheet_update` / `design draft sheet-update` | `cds_draft_sheet_delete` / `design draft sheet-delete` |
| **画面 (`Frame`)** | `cds_draft_put_frame` / `design draft put-frame` | `cds_draft_get`、`cds_draft_pull_winner` / `design draft pull` | `cds_draft_put_frame`、`cds_draft_replace_frames`、`cds_draft_decide_frame` | `cds_draft_delete_frame` / `design draft delete-frame` |
| **便签与连线** | `cds_draft_put_note` / `design draft put-note` | `cds_draft_get` / `design draft show` | `cds_draft_put_note` / `design draft put-note` | `cds_draft_delete_note` / `design draft delete-note` |
| **源锚点保真对账** | — | `cds_draft_fidelity_check` / `POST /boards/:id/fidelity-check` | `fidelity.mjs --dir <目录> --board <BRD-ID>`（生成 `checks/fidelity.json` 过 G-15） | — |

## 标准执行流程

1. **拉取目标框架模板并校验 HTML**：
   ```bash
   python3 .claude/skills/cds/cli/cdscli.py design draft frameworks --project <项目 ID>
   python3 .claude/skills/cds/cli/cdscli.py design draft template --project <项目 ID> --framework <FW-ID> --out /tmp/frame-template.html
   python3 .claude/skills/cds/cli/cdscli.py design draft validate --project <项目 ID> --framework <FW-ID> --file /tmp/01-overview.html --strict
   ```
2. **首轮创建（或按 `--topic` 复用）唯一草稿并写入第 1 张纸**（按场景优先指定 `compare-2` 或 `grid-4`，纸张标题直接写业务名，不带「第 1 张 / 纸张 1」前缀）：
   ```bash
   # 双列前后对比 / A-B 方案（2x2 / 2xN）用 compare-2；8-16 屏全流程总览用 grid-4
   python3 .claude/skills/cds/cli/cdscli.py design draft create --project <项目 ID> --topic <主题代号> --title "<草稿标题>" --sheet-title "初稿方案" --layout compare-2 --empty
   python3 .claude/skills/cds/cli/cdscli.py design draft put-frame active --project <项目 ID> --code 01-overview --order 1 --width 1280 --height 800 --title "<画面标题>" --file /tmp/01-overview.html
   ```
3. **第 2 轮迭代（在同一份草稿里新增第 2 张纸，绝不新建第二份草稿）**：
   ```bash
   python3 .claude/skills/cds/cli/cdscli.py design draft sheet-create <BRD-ID> --project <项目 ID> --title "双栏分屏优化" --layout grid-4 --html /tmp/01-v2.html --html /tmp/02-v2.html
   ```
4. **临时压测草稿的阅后即焚纪律（自测验证专用）**：
   - 如需验证画布排布、保存或视口能力，严禁新建 CDS Docker 测试项目；直接在目标项目下创建带 `[临时压测·自动删除]` 前缀的临时草稿，测试脚本必须用 `try ... finally` 包裹清理步骤：
   ```bash
   python3 .claude/skills/cds/cli/cdscli.py design draft delete <临时 BRD-ID> --project <项目 ID>
   python3 .claude/skills/cds/cli/cdscli.py design draft show <临时 BRD-ID> --project <项目 ID>  # 必须返回 404
   ```
   - 清理后对照测试前后的 `design draft list --summary` 列表 ID，确保零测试垃圾残留。

## 交付给用户的固定三行

完成后用简明中文直接给出：
1. **【位置】** 《设计》主页 -> 「全部时间流」顶部最近更新；
2. **【草稿】** `<BRD-ID> · <草稿标题>`（含当前纸张数、每张纸画面数与比例、套用框架编号）；
3. **【直达】** 真实 CDS 全屏草稿深链 `https://<实际 CDS 域名>/design?project=<项目 ID>&board=<BRD-ID>`（从当前已绑定 CDS 实例读取，不猜域名）。
