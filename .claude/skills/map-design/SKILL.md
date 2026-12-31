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

先找最容易让用户做错的状态。图表和排行混入低频严重异常，列表放两个只在末尾不同的长名，表单放最长单位和错误提示，菜单从屏幕边缘打开。写清用户要辨认哪个对象、依据什么、点开应看到什么、返回后保留什么。对照 R-40 到 R-42，判断何时把图表和多列内容改为可读的行，何时把次要操作收进面板。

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

每个画面量 1280×800、320×568、375×812 和 390×844，浅深各一遍。保留原来的电脑与 375 截图名。除外壳和控件，还会按 R-41 检查可见区域的局部裁切、点按中心和扩展触区，按 R-42 检查 SVG 矩形数据格。脚本不登录、不点开面板。

已经登录的远端预览用同一份检查。用获准的浏览器打开对应页面，等数据出现、动画结束。分别在首屏、切换筛选后、打开弹层时和滚到末尾时执行。记录每种状态，保留第一次失败。

```js
import { probeMobileReadability } from './.claude/skills/map-design/scripts/mobile-readability.mjs';
const { tested, controls, deferred, cells, charts } = await page.evaluate(probeMobileReadability);
```

`controls` 和 `charts` 给出位置和原因。`deferred` 标出当前被固定栏盖住、但还有滚动余量的对象，滑到可见位置和首尾再查。发现一个问题，按共用组件、相同布局和相同操作查其他入口，修复后用原来失败的数据复试。没有测到控件或数据格时，对应项目不能计为通过。Canvas、非矩形图、同名项、只靠颜色表达的状态和返回位置用 R-40 的任务核对。

选中、聚焦、拖动时有没有被切掉一圈，窄窗口和没有显卡的机器行不行，用 `node .claude/skills/cds/scripts/design/states.mjs --page <网址>` 查；给稿件出稿时 `release.mjs check` 会自动查。改正式页面时，选中、聚焦、悬停、按下的外圈另用边缘检查：

```bash
node e2e/edge-audit.mjs --page <网址> --scope "main, [role=dialog]" --out <截图目录>
```

报出来的从滚动区改：里面留一圈内边距，外面用同样大的负外边距补回对齐，再加 `scroll-padding`。占满一整行的外圈画在里侧。不要改成不裁切，也不要只给报出来的那一个元素打补丁。

**全部通过不等于好看。** 按原尺寸逐张看截图。检查内容占比、主次、折行和截断。再按 `rules.md` 里标「人工」的规则逐条看。

手机按[交付前亲自走一遍](../../../.design/map-admin/rules.md#交付前亲自走一遍)实际完成用户任务。每条记录入口、数据条件、可见证据、点按落点与返回状态。能打开、能读懂、能操作、能恢复分别判断。只看到空态、重定向、报错或无权限时，单列未验证的任务和原因。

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
