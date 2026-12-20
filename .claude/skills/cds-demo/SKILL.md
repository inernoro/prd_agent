---
name: cds-demo
description: "指向性个人画板绘制技能（主命令 /cds-demo，好记别名：/cds-draw、/cds-board、「画一下」、「画个画板」、「在画板上画」）。免申请 design-publish 权限，直接在个人自由画板（BRD-*，默认 visibility: personal 仅本人可见不打扰团队）上绘制前端交互原型、多方案对比，或在指定 BRD-* 画板上续画/加屏。正式验收基线稿件（DSN-*）转用 cds-design，源码实施转用 cds-build。"
---

# 个人画板快捷绘制（`/cds-demo` · 别名 `/cds-draw` / `/cds-board` / 「画一下」）

本技能是**指向性的个人画板直画入口**：不走正式设计稿（`DSN-*`）的 14 道门禁与发布审批，不改动仓库业务源码，专门让用户用一句话直接在自己的 CDS 个人自由画板（`BRD-*`）上画界面、摆多方案对比或在已有画板上补画新屏幕。

## 好记触发词与别名

| 触发说法 | 典型口令示例 | 落点 |
| --- | --- | --- |
| **`/cds-demo`**（主命令） | `/cds-demo 画一个会员积分商城的列表与兑换弹窗` | 新建个人自由画板（`BRD-*`） |
| **`/cds-draw`**（直译「画一下」） | `/cds-draw BRD-AFAC6E 再补一屏空状态和移动端 375 视图` | 在指定画板上保留原坐标续画新屏 |
| **`/cds-board`**（直指个人画板） | `/cds-board 对比单表巡检和双栏分屏两个方案` | 新建双排矩阵个人画板并附对比便签 |
| **自然口语**（「画一下」「画个画板」「在画板上画」） | `在个人画板上画一下模型配额告警面板` | 自动匹配项目框架并落入个人空间 |

## 适用边界与正反例

- **正例（立即执行本技能）**：
  - 用户要求在个人画板上绘制新页面、组件样张、交互 Demo 或 2–4 个视觉方向对比；
  - 用户给出 `BRD-XXXX` 编号或 `/design?project=...&board=BRD-XXXX` 链接，要求在上面加一屏、改某一帧或标记新版本；
  - 用户要求把本地 `.html` / `.dc.html` / `.zip` 或 MAP 网页托管页面导入到个人画板。
- **反例（不走本技能）**：
  - 仅只读查询（「看看项目里有哪些画板」）——仅运行 `cdscli design board list` 只读返回，不创建画板；
  - 方案已拍板，需要锁定实施基线、生成 `交接清单.md` 并走客观验收闭环（`DSN-*`）——转用 [`cds-design`](../cds-design/SKILL.md)；
  - 按已定稿的 `DSN-*` 修改正式工程代码——转用 [`cds-build`](../cds-build/SKILL.md)。

## 四条硬约束（每次必守）

1. **零提权直连**：复用当前工作区已有的常规项目级凭据（`cdsp_`）或已配置的画板 MCP（`/api/projects/<项目 ID>/design/boards-mcp`），**绝不申请 `design-publish` 权限**。
2. **默认个人隔离（不打扰团队）**：新建画板默认 `visibility: "personal"`（仅用户本人在《设计》主页左轨「我的个人空间」与个人全部时间流中可见，与其他账号严格隔离）。除非用户明确要求共享到指定团队，否则不要设为 `team`。
3. **禁止擅自建文件夹与乱动坐标**：未明确指定已有文件夹时，`--group` 一律留空（归入外层根目录），**严禁智能体擅自新增文件夹**；续画已有 `BRD-*` 画板时，**严禁重排用户已摆放好的现有画框 `x, y` 坐标**。
4. **必须套用真实系统框架与企业标识**：绘制前先拉取项目已登记的权威框架模板（`FW-MAP-ADMIN` / `FW-CDS-UI` / `FW-LLMGW` / `FW-FIELD-MOBILE`），使用框架自带的双主题令牌与真实品牌图标，严禁手捏虚假 Logo 或裸写失配配色。

## 标准执行流程

### 模式 A：新建个人画板（用户未指定 `BRD-*` 编号）

1. **拉取目标框架模板**：
   - CLI：
     ```bash
     python3 .claude/skills/cds/cli/cdscli.py design board frameworks --project <项目 ID>
     python3 .claude/skills/cds/cli/cdscli.py design board template --project <项目 ID> --framework <FW-ID> --out /tmp/frame-template.html
     ```
   - 或 MCP：`cds_framework_list` -> `cds_framework_get_template`。
2. **基于模板绘制可交互画面并严格自检**：
   - 按用户诉求编写 1–4 张完整可交互 HTML 画框（多方案默认双排矩阵 `grid` 排布，首屏即可完整对比，不超出屏幕横向视口）。
   - 每张 HTML 上传前必须跑严格合规校验，零错误后再上传：
     ```bash
     python3 .claude/skills/cds/cli/cdscli.py design board validate --project <项目 ID> --framework <FW-ID> --file /tmp/frame-1a.html --strict
     ```
3. **创建个人画板并写入画框 + 标记初始版本**：
   - CLI：
     ```bash
     python3 .claude/skills/cds/cli/cdscli.py design board create --project <项目 ID> --title "<画板标题>" --layout grid --visibility personal --empty
     python3 .claude/skills/cds/cli/cdscli.py design board put-frame <BRD-ID> --project <项目 ID> --code 1a --title "<画面标题>" --file /tmp/frame-1a.html --tag-version "V1 初版草图"
     ```
   - 多方案对比时，用 `put-note`（或 MCP `cds_board_put_note`）为每组方案附上简明「定义 / 做法 / 代价」便签。

### 模式 B：在指定画板上接着画（用户指定了 `BRD-*` 或画板链接）

1. **先读现况与历史版本**：
   ```bash
   python3 .claude/skills/cds/cli/cdscli.py design board show <BRD-ID> --project <项目 ID>
   python3 .claude/skills/cds/cli/cdscli.py design board versions <BRD-ID> --project <项目 ID>
   ```
   记录当前 `revision` 与所有已有画框的 `code`、`x`、`y`、`width`、`height`。
2. **增量更新或追加新画框（保留已有坐标）**：
   - 修改指定画框时传入原 `code` 与 `--expected-revision <当前 revision>`（或按版本传入 `--base-version <N>`）；
   - 新增画框时分配新 `code`（如 `1c`、`2a`），不触碰其他画框坐标；
   - 阶段完成时附带 `--tag-version "<本次改动摘要>"`，方便用户在画板顶栏「版本」面板一键回滚。

## 交付给用户的固定三行

完成后用简明中文直接给出：
1. **【位置】** 《设计》主页 -> 左侧「我的个人空间」（或「全部时间流」顶部今天更新）；
2. **【画板】** `<BRD-ID> · <画板标题>`（含本次画面数、套用框架编号与已标记版本号 `Vn`）；
3. **【直达】** 真实 CDS 全屏画板深链 `https://<实际 CDS 域名>/design?project=<项目 ID>&board=<BRD-ID>`（从当前已绑定 CDS 实例读取，不猜域名）。
