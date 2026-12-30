# 视觉协作与先看草稿方法论（便捷 · 简单 · 可见性 · 对比性 · 同步框架）

> 本手册随 `cds` 核心技能整包分发，凡接入 CDS 的项目自动生效。用户无需记住特定斜杠命令，只要要求优化页面、重构样式、做 Demo 或调整界面布局，智能体默认按本流程推进。

## 一、什么时候自动走先看草稿与前后对照

| 需求类型 | 默认轨道 | 权限与草稿规则 | 什么时候动业务源码 |
| --- | --- | --- | --- |
| **已有页面改版 / 体验优化 / 去横线降噪 / 布局与控件收口 / 防回归改造** | **1:1 左旧右新对照草稿**（`BRD-*` 新命名纸张，`N 行 x 2 列` 同壳对照） | **免申请 `design-publish` 权限**；复用当前项目凭据，权限随项目共享；同一对话或主题只用 1 份草稿，多轮迭代新增业务命名「纸张」（禁叫「纸张 2」） | 智能体自审实拍无误 -> 发草稿链接给人类 -> **人类拍板后才改业务源码** |
| **全新页面 / Demo 演示 / 多套视觉方向选型** | **同草稿多方案纸张**（`BRD-*`，默认 `compare-2` 或 `grid-4` 结构化预设） | 免申请 `design-publish` 权限；同草稿多纸张演进，严禁另建重复草稿或擅自建新文件夹 | 挑定胜出方案并获人类确认后落地（或按需转 `DSN-*` 锁定基线） |
| **纯后端逻辑 / 接口修 Bug / 单行文案微调 / 已获批的实施阶段** | 直接实现并自测 | 走常规开发、单测与回归路径 | 直接修改，无需画草稿 |

**原则一句话**：只要改动会明显影响用户肉眼所见（尤其是原本就不错、怕越改越差的页面），先用 1 份免申权草稿把现状和改版摆在同一屏幕上让人看清，拍板后再动代码，绝不靠口头文字猜效果。

## 二、直观性四铁律（看得清、不跳动、可净屏、验双主题）

1. **严格的 1:1 同壳同坐标「翻页零跳动」**
   - 左列放现状（`01-*-before`、`03-*-before`...），右列放改造后（`02-*-after`、`04-*-after`...），优先用 `--layout compare-2` 自动排布双列矩阵，或显式锁死左列 `x = 60`、右列 `x = 1610`、同行 `y` 相等（桌面画幅 `1440 x 900`，行距 `1040`）。
   - 左右两屏必须使用完全一致的外壳坐标、侧边导航、真实业务文案与数据量，**只呈现本轮净变化**；在全屏「演示」模式下按键盘左右方向键翻页时，外框纹丝不动，1 秒看清增减。
   - 禁止画跨画框的贝塞尔连线：左右并排就是最强因果对照。
2. **右上角常驻双开关审阅坞（Reviewer Tips）**
   - 左屏（Before）用克制虚线框 + 珊瑚红编号胶囊（如 `问题 1 · 同排按钮三种高度`）框在真实病灶处；右屏（After）在同坐标用翠绿编号胶囊（如 `改版 1 · 顶栏三控件统一等高无框`）交代解法。
   - 每屏右上角固定放置轻量毛玻璃控制坞，内置两个按钮：
     - **`隐去问题红标` / `隐去改版绿标`**：一键切换 `body[data-hide-tips="true"]`，立刻隐藏全部批注与导读横条，100% 还原无遮挡真实产品画面；
     - **`切换深浅主题`**：一键切换 `document.documentElement.dataset.theme`（`light` / `dark`），当场核对白天不脏、黑天不糊。
3. **无横线表面减法 + 注意力保护（对应 `FW-CDS-UI` R-05 / R-06 / R-15）**
   - **同面无分割线**：二级侧栏与内容区共底呼吸，取消通栏 `border-bottom` / `border-right` 与卡片缩略图腰斩线，改用三层表面明度差与留白分组。
   - **同排控件统一**：同一水平工具栏或顶栏按钮组严格统一高度、圆角、字号与字重；次级动作采用浅底无描边填充（`surface-sunken`），单屏只保留唯一实心主色 CTA，禁止左右重复展示同一标题。
   - **去文字墙与渐进披露**：超过 3 行的长段落规则、40 格以上的工程对照矩阵、原始 HTML / JSON 源码默认只展示 1 句人话结论 + 关键胶囊或视觉标本，详情挂受控开关按需展开；0 待审队列与全默认 0 覆写台账默认收为单行摘要条。
   - **双主题真同步**：色卡、组件/状态样张与卡片内的紧凑缩略图必须默认随 `[data-theme]` 同步翻转，深色下杜绝刺眼白底块。
   - **全仓移动端公共硬公约（`.design/mobile-common/rules.md` · `M-01` ~ `M-11`，活体 7 纸 30 帧标杆库见 `BRD-F7D9AE`）**：MAP / CDS / LLMGW 共享同一套 375 公共底线、仅各自声明差异特性。核心包括：首屏工作区 `>= 60%`（禁桌面侧栏硬竖排，走顶栏胶囊+Tab / 底部半屏 Sheet / 列表钻取）；顶栏+工具条 `<= 112px`（禁重复 H1 墙）；外观 `32–36px` 与 `44×44px` 透明触区分离；单调字阶 `16 > 14 >= 13 > 11–12` 与单 `12px` 左基线；唯一搜索框且隐废网格钮；`> 4` 项页签无滚条横滑、`> 2` 行告警折为 `<= 36px` 单行摘要；列表禁多实心主色砖、媒体卡改 1 列防截断、性能环改左环右结论防腰斩；高危动作物理隔离进二次确认 Sheet、`< 768px` 弹窗转 Bottom Sheet；移动端对照帧配「热区与基线」开关并过 `MOBILE_AESTHETIC_FN`（9 项全绿）。
4. **先自审、再交人（严禁把坏图甩给用户）**
   - 每张 HTML 写入草稿前必须跑 `design draft validate --strict` 达到零错误、零告警（零 Emoji、零圆圈数字、走主题 CSS 变量、合规响应式尺度）。
   - 推上草稿后，智能体必须亲自在浏览器打开草稿链接自检：双列矩阵整齐无重叠、演示模式左右翻页外壳零跳动、右上角两个 Tips 开关有效、深浅双主题无叠字截断。自审未通过前严禁把链接发给用户。

### 可直接复用的审阅坞最小片段

```html
<div class="tips-dock" role="toolbar" aria-label="审阅辅助工具">
  <span class="tips-pill tips-pill--after">改版后 After · 4 项收敛</span>
  <button type="button" onclick="document.body.dataset.hideTips = document.body.dataset.hideTips === 'true' ? '' : 'true'; this.textContent = document.body.dataset.hideTips === 'true' ? '显示改版绿标' : '隐去改版绿标';">隐去改版绿标</button>
  <button type="button" onclick="const r = document.documentElement; r.dataset.theme = r.dataset.theme === 'dark' ? 'light' : 'dark';">切换深浅主题</button>
</div>
```

配套样式要点：`.tip-annot` 与顶部导读条在 `body[data-hide-tips="true"]` 下统一 `display: none !important;`；`.tips-dock` 固定在画框右上角 `z-index: 90` 且不压住页面主操作按钮。

## 三、最短执行命令（免申权直达草稿）

先对真实线上或本地目标页完成全视口只读走查（桌面浅色/深色 + 子视图 + 弹窗抽屉 + `375x812` 窄屏，顺手核对最近 PR 避免覆盖他人未合入新版），再执行：

```bash
CLI="python3 <技能根>/cds/cli/cdscli.py"

# 1. 拉取当前项目权威设计框架与外壳模板（严禁手捏品牌图标或编造色值）
$CLI design draft frameworks --project <项目 ID>
$CLI design draft template --project <项目 ID> --framework <FW-ID> --title "<页面名>" --out /tmp/02-after.html

# 2. 按 1:1 同壳写出 Before / After 成对 HTML 后，逐张跑严格校验（0 errors / 0 warnings）
$CLI design draft validate --project <项目 ID> --framework <FW-ID> --file /tmp/01-before.html --strict
$CLI design draft validate --project <项目 ID> --framework <FW-ID> --file /tmp/02-after.html --strict

# 3. 同一主题复用 1 份草稿（首次用 create --topic，后续轮次用 sheet-create 新增具名纸张）
$CLI design draft create --project <项目 ID> --topic "<稳定主题键>" --title "<草稿标题>" --layout compare-2 --empty
$CLI design draft sheet-create <BRD-XXXX> --project <项目 ID> --title "<业务模块·去横线对照>" --layout compare-2

# 4. 按成对顺序写入画框（奇数 Before 左列，偶数 After 右列）
$CLI design draft put-frame <BRD-XXXX> --project <项目 ID> --sheet <sheetId> --order 1 --code 01-before --title "01 现状 · <痛点摘要>" --file /tmp/01-before.html --width 1440 --height 900
$CLI design draft put-frame <BRD-XXXX> --project <项目 ID> --sheet <sheetId> --order 2 --code 02-after  --title "02 改版后 · <收敛摘要>" --file /tmp/02-after.html  --width 1440 --height 900
```

若项目未接入 CDS，可按 `cds-contrast` 技能产出零外部依赖的单文件双列对照 HTML（支持本地浏览器打开或上传至网页托管分享）。

### 交付给人类时必附的三条审阅小贴士

每次把对照草稿链接发给用户时，固定附上：
1. **横看总览**：打开链接即见「左现状 Before / 右改版后 After」双列矩阵，同行横向对比一目了然；
2. **原地翻页**：点右上角「演示」后按键盘左右方向键，可在 1:1 锁死的外壳坐标下原地翻页查看净变化；
3. **净屏验色**：点每屏右上角「隐去问题红标 / 隐去改版绿标」还原零遮挡纯净画面，点「切换深浅主题」验证白天与黑天效果。

## 四、拍板落地与框架同步闭环

人类批准对照草稿后，才进入正式源码改动，并走完整交付闭环：

1. **按右列 After 逐项落地源码与回归测试**：保持业务功能、键盘焦点、路由与已有契约零退化；本地通过类型检查、构建与自动化测试。
2. **先合并主干再更新线上**：提交 PR 并等待全部 CI 门禁全绿，先合入 `main` 主干，再触发目标线上或预览环境更新，禁止跳过主干直接把未合并分支推到生产或主站。
3. **真机全视口复验**：在更新后的真实页面上核对桌面浅色、桌面深色与 `375x812` 移动端（零横向溢出、顶栏控件等高齐平、深色模式无刺眼亮白残留）。
4. **反哺设计规范与框架版本（让经验留给所有人）**：只要本轮沉淀出了跨页面可复用的视觉或交互规律（如无横线层次、控件高度规范、渐进披露规则、深色或窄屏适配），必须同步更新仓库内的 `.design/<框架目录>/rules.md` 与 `charter.json`，再按 [cds-design](../../cds-design/SKILL.md#发布框架) 发布新版框架（`cdscli --workspace-credential framework publish`），把新版本 `adoptionUrl` 与变更摘要交给项目成员点击「确认采用」。下次任何人或智能体接入本项目，一开工就能直接继承最新框架标准。
