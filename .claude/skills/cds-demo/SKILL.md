---
name: cds-demo
description: "指向性自由画板绘制技能（主命令 /cds-demo，好记别名：/cds-draw、/cds-board、「画一下」、「画个画板」、「在画板上画」）。免申请 design-publish 权限，画板随 CDS 项目权限共享（拥有项目或同仓联合项目权限即可访问与协同编辑，联合项目占一份存储即可），直接在自由画板（BRD-*）上按顺序与规范比例绘制前端交互原型、多方案对比或在指定画板上迭代版本。正式验收基线稿件（DSN-*）转用 cds-design，源码实施转用 cds-build。"
---

# 自由画板快捷绘制（`/cds-demo` · 别名 `/cds-draw` / `/cds-board` / 「画一下」）

本技能是**指向性的自由画板直画入口**：不走正式设计稿（`DSN-*`）的 14 道门禁与发布审批，不改动仓库业务源码，专门让用户用一句话直接在当前 CDS 项目的自由画板（`BRD-*`）上画界面、摆多方案对比或在指定画板上按版本迭代。

## 好记触发词与别名

| 触发说法 | 典型口令示例 | 落点 |
| --- | --- | --- |
| **`/cds-demo`**（主命令） | `/cds-demo 画一个会员积分商城的列表与兑换弹窗` | 新建项目自由画板（`BRD-*`） |
| **`/cds-draw`**（直译「画一下」） | `/cds-draw BRD-AFAC6E 再补一屏空状态和移动端 9:16 视图` | 在指定画板上按 `order` 顺序续画新屏 |
| **`/cds-board`**（直指画板） | `/cds-board 对比单表巡检和双栏分屏两个方案` | 新建双排矩阵自由画板并附对比便签 |
| **自然口语**（「画一下」「画个画板」「在画板上画」） | `在画板上画一下模型配额告警面板` | 自动匹配项目框架并写入项目画板 |

## 适用边界与正反例

- **正例（立即执行本技能）**：
  - 用户要求在画板上绘制新页面、组件样张、交互 Demo 或 2–4 个视觉方向对比；
  - 用户给出 `BRD-XXXX` 编号或 `/design?project=...&board=BRD-XXXX` 链接，要求加一屏、修改某一屏或做 V2 整版升级；
  - 用户要求把本地 `.html` / `.dc.html` / `.zip` 或 MAP 网页托管页面导入到自由画板。
- **反例（不走本技能）**：
  - 仅只读查询（「看看项目里有哪些画板」）——仅运行 `cdscli design board list` 只读返回，不创建画板；
  - 方案已拍板，需要锁定实施基线、生成 `交接清单.md` 并走客观验收闭环（`DSN-*`）——转用 [`cds-design`](../cds-design/SKILL.md)；
  - 按已定稿的 `DSN-*` 修改正式工程代码——转用 [`cds-build`](../cds-build/SKILL.md)。

## 五条硬约束（每次必守）

1. **零提权直连 · 画板随项目走**：复用当前工作区已有的常规项目级凭据（`cdsp_`）或画板 MCP（`/api/projects/<项目 ID>/design/boards-mcp`），**免申请 `design-publish` 权限**。画板默认随 CDS 项目权限走——拥有该项目（或同仓联合项目）权限的成员均自动享有查看与编辑权，联合项目共用同一存储槽位（占一个即可），**不单独建子团队或按个人账号隔离**。
2. **版本演进与画框槽位严格分离（严禁同场堆叠多版本）**：
   - 同一张画布在任意时刻**只承载当前版本的多个业务页面**（如 `01-overview`、`02-detail`、`03-modal`）或**同轮并行对比方案**（如 `plan-a`、`plan-b`）；
   - **单屏迭代（V1 -> V2）**：必须**复用原 `code`** 原地覆盖并传 `--tag-version "V2 ..."`；
   - **整版重绘（V1 -> V2 屏幕结构变化）**：必须调用 MCP `cds_board_replace_frames` 或 CLI `cdscli design board replace-frames <BRD-ID> --html ... --tag-version "V2 ..."` 一次性替换当前画布（系统会自动将 V1 留存在顶栏「版本」历史快照供随时回看/回滚），**严禁使用 `1a..1f` + `2a..2h` 或 `v1-*` + `v2-*` 把新旧两版同时堆在同一张画布上**！
3. **显式规定顺序与标准画幅比例（横平竖直适屏铺满）**：
   - 每张画框必须用 `--order 1, 2, 3...`（或 `01-`、`02-` 数字前缀代号）明确阅读次序；
   - 桌面端统一采用 `16:10` / `16:9`（推荐 `1280x800` 或 `1440x900`），移动端统一采用 **`9:16`**（推荐 `390x844` 或 `375x812`）；同画板含桌面与移动屏时，将移动 `9:16` 画框排在桌面主流程之后成组编号，确保画布「双排矩阵」与「适屏铺满」格式化时横平竖直、按当前屏幕可视角度最大化铺满。
4. **禁止擅自建文件夹与乱动手工坐标**：未明确指定已有文件夹时，`--group` 一律留空（归入外层根目录），**严禁智能体擅自新增文件夹**；增量补单屏时**严禁重排用户已手工摆好的现有画框 `x, y` 坐标**。
5. **必须套用真实系统框架与企业标识**：绘制前先拉取项目权威框架模板（`FW-MAP-ADMIN` / `FW-CDS-UI` / `FW-LLMGW` / `FW-FIELD-MOBILE`），使用框架自带的双主题令牌与真实品牌图标，严禁手捏虚假 Logo。

## 标准执行流程

### 模式 A：新建项目自由画板（用户未指定 `BRD-*` 编号）

1. **拉取目标框架模板**：
   ```bash
   python3 .claude/skills/cds/cli/cdscli.py design board frameworks --project <项目 ID>
   python3 .claude/skills/cds/cli/cdscli.py design board template --project <项目 ID> --framework <FW-ID> --out /tmp/frame-template.html
   ```
   （或 MCP：`cds_framework_list` -> `cds_framework_get_template`）
2. **基于模板绘制可交互画面并严格自检**：
   - 桌面画框传 `1280x800`，手机 `9:16` 画框传 `390x844`，每张 HTML 上传前跑严格合规校验：
     ```bash
     python3 .claude/skills/cds/cli/cdscli.py design board validate --project <项目 ID> --framework <FW-ID> --file /tmp/01-overview.html --strict
     ```
3. **创建画板并按 `order` 顺序写入画框 + 标记初始版本**：
   ```bash
   python3 .claude/skills/cds/cli/cdscli.py design board create --project <项目 ID> --title "<画板标题>" --layout grid --empty
   python3 .claude/skills/cds/cli/cdscli.py design board put-frame <BRD-ID> --project <项目 ID> --code 01-overview --order 1 --width 1280 --height 800 --title "<画面标题>" --file /tmp/01-overview.html --tag-version "V1 初版方案"
   ```
   多方案对比时用 `put-note`（或 MCP `cds_board_put_note`）附上「定义 / 做法 / 代价」便签。

### 模式 B：在指定画板上续画或升级版本（用户指定了 `BRD-*`）

1. **先读现况与历史版本**：
   ```bash
   python3 .claude/skills/cds/cli/cdscli.py design board show <BRD-ID> --project <项目 ID>
   python3 .claude/skills/cds/cli/cdscli.py design board versions <BRD-ID> --project <项目 ID>
   ```
2. **按场景选择单屏覆盖、追加新屏或整版升级**：
   - **微调已有某屏**：复用原 `--code` + `--expected-revision <当前 revision>` + `--tag-version "V2 ..."` 原地覆盖；
   - **补画同版本新页面**：传新 `--code 05-mobile --order 5 --width 390 --height 844` 追加，不动已有坐标；
   - **V2 整版重设计**：调用 MCP `cds_board_replace_frames` 或 CLI `cdscli design board replace-frames <BRD-ID> --project <项目 ID> --html /tmp/01.html --html /tmp/02.html --tag-version "V2 重构版"`，旧版自动归入顶栏「版本」历史，画布始终干净只留当前版本。

## 交付给用户的固定三行

完成后用简明中文直接给出：
1. **【位置】** 《设计》主页 -> 「全部时间流」顶部今天更新；
2. **【画板】** `<BRD-ID> · <画板标题>`（含本次画面数、顺序与比例、套用框架编号与已标记版本号 `Vn`）；
3. **【直达】** 真实 CDS 全屏画板深链 `https://<实际 CDS 域名>/design?project=<项目 ID>&board=<BRD-ID>`（从当前已绑定 CDS 实例读取，不猜域名）。
