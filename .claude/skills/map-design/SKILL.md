---
name: map-design
description: MAP 后台页面（prd-admin）的唯一设计标准。新建、改版、统一或检查 MAP 页面的样式时使用，用 cds-design 给 MAP 出稿前也先读它。手机适配默认沿用山野版移动端规范。触发词："设计页面"、"页面改版"、"统一样式"、"修复样式"、"页面太乱"、"圈圈套圈圈"、"按 MAP 标准"、"移动端适配"、"山野风格"、"surface check"、"/map-design"、"/fix-surface"。CDS 自己的界面不用它。
---

# MAP 页面设计（`/map-design`）

> 标准本身在 [`.design/map-admin/`](../../../.design/map-admin/rules.md)，CDS「设计 › 框架」里的 `FW-MAP-ADMIN` 从这里发布。本技能说怎么用它。

## 一、先读这三份

1. [`rules.md`](../../../.design/map-admin/rules.md) 收录通用规则与检查办法，第四节是手机规范。末尾列了适用范围。
2. [`components.md`](../../../.design/map-admin/components.md)：三种页面骨架、共用件、常见的错和改法。
3. 同类页面的正式代码。参考页是知识库、网页托管和产品评审。

动手前用一句话写下：谁来这一页，第一件事做什么。那件事占首屏最大的一块，也是唯一的主按钮。

**涉及手机，或将电脑页面改成双端时，默认按山野版执行。** 直接读[第四节「手机」](../../../.design/map-admin/rules.md#四手机)和[手机页面怎么套用](../../../.design/map-admin/components.md#手机页面怎么套用)。先选同类页面，确定普通入口、继续和新建各到哪里，再决定顶栏、加号与滚动由谁接管。保留电脑端已有操作。用户只说「按 MAP 规范」时也沿用这些选择。

## 二、做页面

1. **选骨架**：列表页、左右两栏、缩略图网格，三选一。起步代码在 [`starter/`](starter/)（`ListExample.tsx`、`WorkspaceExample.tsx`），复制后换成自己的内容。
2. **列出顶部每个控件**，逐个决定留、并、收、删。左侧导航已经写了页名，就不再放图标和页名；偶尔才改的排序和尺寸收进「显示」。
3. **数边框**：从最外面数到内容，数到第二圈就拆掉一圈。
4. **用共用件**。缺了什么就加到 `components/design/`，不在页面里另写一份。
5. **改老页面时先拆再加**：先去掉外框、图标方块、重复的说明和页面自带背景，再看还缺什么。业务行为、`data-tour-id` 锚点和权限判断原样保留。

改的是别人正在做的模块时，先确认归属。

## 三、量一遍，再看一遍

```bash
node .claude/skills/map-design/scripts/measure.mjs --page <网址或 dist/index.html> --screens <画面,画面> --out <截图目录> --source <页面源码目录>
```

它在真实浏览器里量电脑和手机、浅色和深色，共四种情况，按规则编号报没过的项：边框嵌套、主按钮个数、对比度、横向溢出、控件等高、闲置重绘、写死的颜色。需要登录的线上页面它打不开，用原型或本地服务量。

选中、聚焦、拖动时有没有被切掉一圈，窄窗口和没有显卡的机器行不行，用 `node .claude/skills/cds/scripts/design/states.mjs --page <网址>` 查；给稿件出稿时 `release.mjs check` 会自动查。改正式页面时，选中、聚焦、悬停、按下的外圈另用边缘检查：

```bash
node e2e/edge-audit.mjs --page <网址> --scope "main, [role=dialog]" --out <截图目录>
```

报出来的从滚动区改：里面留一圈内边距，外面用同样大的负外边距补回对齐，再加 `scroll-padding`。占满一整行的外圈画在里侧。不要改成不裁切，也不要只给报出来的那一个元素打补丁。

**全部通过不等于好看。** 打开四张截图自己看：内容是不是最大的一块，主次一眼能不能分清，有没有该并排却叠在一起的内容。再按 `rules.md` 里标「人工」的规则逐条看。

手机按[交付前亲自走一遍](../../../.design/map-admin/rules.md#交付前亲自走一遍)补短屏、长标题、滑到末尾、面板和键盘、返回与恢复。测量脚本只检查实际显示的底栏。能滑、能点和恢复正确需要走真实路径。

改了正式代码还要跑：`pnpm tsc`、`pnpm lint`、`pnpm test`。页头、嵌套卡片、整页背景、写死颜色都有测试守着。

给用户看对比图时，一页一张、原始大小，不拼成小图。

## 四、用 CDS 自由画板探索方案与用 cds-design 给 MAP 出正式稿

1. **前端方案探索 / Demo 预演（优先走 CDS 个人自由画板，免申请权限）**：
   - 在敲定复杂页面或做多方向对比前，优先通过 CDS 画板 MCP（`/api/projects/<项目>/design/boards-mcp`）调用 `cds_framework_get_template`（`frameworkId: "FW-MAP-ADMIN"`）获取带正版 MAP 折叠 M 品牌徽标与双主题根令牌的代码框架模板，跑通 `cds_framework_validate`（`strict: true`）后用 `cds_board_create` 创建自由画板（`BRD-*`）。
   - **画板无需申请 `design-publish` 权限**，且默认 `visibility: "personal"` 属于个人空间，不混入团队共享《设计》主页、不打扰他人；直达链接发给用户选定方向后，再写正式产品代码或转入正式设计稿。
2. **正式结构化设计稿（照 [`cds-design`](../cds-design/SKILL.md) 走，需 `design-publish` 权限）**，MAP 这边只有三点不同：
   - 脚手架指定框架：`cdscli --workspace-credential design scaffold --framework FW-MAP-ADMIN --dir design/<目录> --title "<标题>"`。它会配好 prd-admin 的构建参数，并把 `starter/` 放进稿件的 `src/`，不用从空文件开始。
   - 先构建一次确认能打开，再把示例页换成要设计的页面。演示数据用 `demoApi(/地址/, () => 数据)` 登记，没登记的请求一律返回失败。
   - 自检直接写回稿件：在上面的量法里加 `--result design/<目录>/checks/result.json`。标「人工」的规则看过截图后再填。

## 五、改标准

标准只有一份，改它就是改所有页面的约定：

1. 先改 `.design/map-admin/` 里的文件。已发布的规则编号不改含义、不复用，要加就往后编。
2. 颜色和圆角来自 `prd-admin/src/styles/tokens.css`。CDS「05 移动端规范」从 `rules.md` 第四节和 `components.md` 的手机表格生成。修改这些来源后运行 `node .claude/skills/map-design/scripts/framework.mjs` 重新生成，不手改 `tokens.json`。
3. 能自动判断的规则，同时补进 `measure.mjs` 或 `prd-admin` 的测试。
4. 提交并推送后发布新版：先用 `framework.mjs --pack <文件>` 打包，再按 [发布框架](../cds/reference/design-intake.md#发布框架) 发 `FW-MAP-ADMIN`，`--source-path .design/map-admin`。新版要由项目成员在 CDS「设计 › 框架 › 采用」里确认，之后的新稿才会默认用它。
