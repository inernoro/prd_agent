---
paths:
  - ".claude/skills/daily-report-summary/**/*.html"
  - ".claude/skills/daily-report-summary/**/*.py"
  - ".claude/skills/weekly-update-summary/**/*.html"
  - ".claude/skills/weekly-update-summary/**/*.py"
  - ".claude/skills/create-visual-test-to-kb/**/*.py"
  - "scripts/tests/test_report_emblems*.py"
---

# 汇报产物视觉设计系统：刊物给人读，验收报告给人看图

**一句话**：日报和周报是「米多刊系」，共享纸墨基因、各留一个身份色；验收报告和每日巡检不是刊物，首屏只有结论和一张大图（第四节）。移动端必须可见，验收模板的契约标记不许动。
**什么时候撞上**：改任何报告模板或报告生成脚本。

> 第一到第三节只管日报和周报：一家出版社的刊物，共享同一套纸墨基因，各自保留一个身份色与版式个性。
> 验收报告和每日巡检按第四节。

---

## 一、共享基因（所有刊物必须一致，禁止各自发明）

### 1.1 色彩 token（纸墨系）

| Token | 值 | 用途 |
|---|---|---|
| `--paper` | `#f7f1e8` | 页面底色（暖纸） |
| `--paper-2` | `#fffdf8` | 卡片/面板表面 |
| `--ink` | `#211d18` | 主文字/主线条（油墨黑） |
| `--ink-2` | `rgba(33,29,24,0.74)` | 正文次级 |
| `--ink-3` | `rgba(33,29,24,0.48)` | 弱化说明/mono 小标 |
| `--line` | `rgba(33,29,24,0.14)` | 细分隔线 |
| `--line-2` | `rgba(33,29,24,0.30)` | 强分隔线 |

语义色全刊系统一：通过 `#1a7f37`、警示/有条件 `#9a6700`、失败 `#b42318`。

### 1.2 字体三栈

- 衬线 `--serif`（Source Serif 4 / Songti SC / Noto Serif SC）：大标题、刊名、数字大字
- 无衬线 `--sans`（PingFang SC / HarmonyOS Sans SC）：正文
- 等宽 `--mono`（SF Mono / JetBrains Mono）：kicker 小标（配 `letter-spacing: 0.14em+`）、期号、PR 号、数据标签

### 1.3 版面签名元素（认出「这是米多的报告」靠这些）

1. **报头 masthead**：色块 stamp（"MAP"，身份色底 + `3px 3px 0` 硬投影）+ 衬线刊名 + mono 英文刊名 + 底部粗墨线（日报 2.5px 单线；周刊 3px+1px 双线）
2. **期号 dateline**：mono 小字横条，关键数字用身份色加粗
3. **硬投影**：`Npx Npx 0 rgba(33,29,24,x)`，禁止柔和大模糊阴影
4. **kicker**：mono + 宽字距 + 身份色的栏目眉（如「封面故事 · COVER STORY」）
5. **数据页脚 stat-row + 刊尾 colophon**：衬线大数字统计条 + mono 版权行
6. **版画插图**：内联 SVG，油墨 + 身份色双色、hatch 纹理、描边为主（禁 data:image）
7. **纯 CSS 图表**：横条 hbar / 竖条 vchart / 瀑布格 waffle / 堆积条 stack，数字一律来自 git 真实数据
8. **刊徽水印**：报头右上角一枚天体刊徽，`opacity ≈ 0.13`，垫在右侧 mono 小字**背后**（见 §1.4）

### 1.4 刊徽注册表（一刊一徽，天体家族）

刊系此前只靠身份色区分刊物，缩略图或黑白打印下几乎分不出来。故每刊配一枚天体刊徽，
按**时间尺度**排序，读者扫一眼就知道拿的是哪种报：

| 刊物 | 刊徽 | `data-emblem` | 身份色 | 语义 |
|---|---|---|---|---|
| 日报 | 月亮 | `moon` | 赭红 `#c05b3c` | 一夜之间的事 |
| 周报 | 地球 | `earth` | 靛蓝 `#4f46e5` | 自转一周 |
| 月报 | 太阳 | `sun` | 琥珀金 `#a16207` | **预留**，月报模板尚未落地 |

**画法必须与刊系插图同语法**：剪影 + hatch 刻线 + 身份色低透明填充，`viewBox="0 0 120 120"`，
`currentColor` 上色。**禁止画成经纬线框球那类线框图**——线框是 clipart 长相，与月亮/太阳的
剪影语法不是一套，摆在一起会显得突兀（2026-07-31 周报刊徽第一版即因此返工）。

**板式固定为「衬字水印」**：绝对定位在 `.masthead` 右上角，`z-index:0` 垫在 `.t/.r/.stamp`
之下，`pointer-events:none`。`right` 取负值不会撑出横向滚动条——`.paper` 左右 padding
（34px / 移动端 16px）都大于该偏移。

尺寸按刊物报头的实际紧凑度**等比**取，不是全刊系一个数：

| 产物 | key | 桌面 | 窄屏 | 断点 | 桌面偏移 | 窄屏偏移 | 依据 |
|---|---|---|---|---|---|---|---|
| 日报 / 周报模板 | `template` | 92px | 70px | `max-width:640px` | `top:-14px; right:-8px` | `top:-8px; right:-4px` | 报头 stamp 46px、`padding-bottom:14px` |

断点也必须登记，否则「窄屏那一档」是个没有边界的说法：把 `max-width:640px` 改成
`max-width:1px`，窄屏尺寸原样写在那里、守卫照样找得到并判绿，而任何真实手机都仍然
拿到 92px 桌面刊徽（2026-07-31 review 实测）。断点与 §1.5 的全刊系收边距断点同值。

窄屏偏移随尺寸一起收（刊徽变小，压进报头的量也要变小），两档都必须登记——**只登记桌面档
等于窄屏可以随便漂**：把窄屏的 `right` 改成 `-200px`，刊徽整个移出屏幕，
而只查桌面偏移的守卫照样判绿（2026-07-31 review 实测）。

刊徽 viewBox 是正方形，故 `height` 必须等于 `width`。

**上表是尺寸的唯一来源。** `scripts/tests/test_report_emblems.py` 在运行时**解析本表**
再去比对各产物的 CSS——不是在测试里另存一份副本。这一点是刻意的：守卫本身若持有
规则数值的拷贝，就成了本规则要防的同一种分裂（改规则不改守卫仍绿、改实现加守卫
不改规则也仍绿），等于在防漂移的工具里内置了一处漂移。改尺寸只改本表，
实现跟不上会红；表格结构或 key 变动导致解析失败也会红，不会静默退化。

**拷贝靠守卫钉住**：报告模板必须自包含（内联 SVG，无外部资源），所以刊徽在
日报模板和周报模板里各存一份，无法 import 共享——这正是
`predicate-and-wiring-discipline.md` 形状 3（判据分裂后各自漂移）的土壤。
`scripts/tests/test_report_emblems.py`（CI 自动执行）扫真实文件，钉死：每刊有且只有自己那枚徽、
SVG 内部 id 可解析、id 带 `emb-` 前缀防与正文插图撞车、`.emblem` 规则确有绝对定位与低透明度。
**新增刊物时**：在上表加一行 → 把 SVG 内联进该刊产物 → 在守卫的 `EXPECTED` 加一条，三步缺一不可。

### 1.5 硬约束（全刊系）

- **移动端可见**：必带 `<meta viewport>`；双栏 `@media(max-width:760px)` 塌单栏；表格包 `overflow-x:auto` 容器；`@media(max-width:640px)` 收内边距
- **自包含**：内联 CSS，无外部 http 资源
- **禁 emoji**（CLAUDE.md 规则 0）；重要程度用文字分级 + 色彩
- 知识库渲染的刊物（日报/周报）额外禁 `<script>`、禁 `data:image`（publish.py 硬闸）

### 1.6 证据图契约（{{IMG:}} 占位的样式归谁管）

**原则：占位符的样式契约必须挂在「展开物自己」上，不能挂在「作者可能用也可能不用的容器」上。**

`{{IMG:<name>}}` 由 publish.py 展开成裸 `<figure><img><figcaption></figure>`，不带任何 class；
作者可以把它放在正文任何位置。若尺寸规则只写成 `.story figure img{width:100%}`，那么
放在 `.story` 之外的证据图就拿不到任何约束，按截图原始物理像素平铺——2x 采集常见
2880x1800，是 960px 版心的三倍，整页横向溢出。模板样例里的图恰好都在 `.story` 里，
所以「看起来有样式」，保证却不成立（`predicate-and-wiring-discipline.md` 形状 9）。
2026-09-07 日报「视察评审」附加章节实测踩中，用户反馈「截图尺寸过大」。

四条硬约束，`scripts/tests/test_report_evidence_figure.py`（CI 自动执行）钉死前两条，
publish.py 发布闸钉死后两条：

1. 知识库刊物模板必须有**无作用域**的 `figure img` 规则，胜出的 `width` 为 `100%`；
   **任何别的选择器里带 `img` 标签标记的规则**（更高特异性如 `body figure img`、`img[alt]`、
   `img.x`、`FIGURE IMG`、`!important`、`@media` 内）都不许把 width 改成别的值——判据不解析
   选择器语法也不算层叠，按形状 6 保守拒收打架的声明；宁可误拒也不再追语法维度
   （`figure.art` 版画插图是 `<svg>` 不是 `<img>`，不在此列）
2. 该规则匹配的必须是 publish.py `img_embed()` **实际吐出**的标签——守卫跑真函数拿产物再比对，
   不扫源码字面量
3. `{{IMG:}}` / `{{EVIDENCE}}` 必须**独立成行**（整行只有这一个占位）：塞进标签属性会把整段
   `<figure>` 展开进 `src=""` 漏出原始标记；和文字同行或包在 `<p>`/`<span>` 里会让块级
   `<figure>` 把父元素拆成两半；publish.py 命中即拒发
4. 图说（figcaption）来自 manifest 的 `caption`，正文里写的 alt/figcaption 不会被采用——
   要改图说就改 manifest；publish.py 对单张超过 1.5MB 的图给出告警，日报这类**阅读用**刊物
   取证时 `deviceScaleFactor` 用 1（验收档案才需要 2x 做像素比对）

---

## 二、刊物个性设定（一刊一色一版式，禁止互相串味）

| 刊物 | 定位隐喻 | 身份色 | 版式个性 | 模板/生成器 | 去向 |
|---|---|---|---|---|---|
| **日报** | 日报纸（今日大事早知道） | 赭红 `--terra: #c05b3c` | 报纸版：TL;DR 头版 + 头条展开 + 优化/修复双栏 + 数据版 | `daily-report-summary/reference/report-template-html.html` | 知识库「日报知识库」 |
| **周报** | 周刊杂志（一周纵深读本） | 靛蓝 `--indigo: #4f46e5` | 周刊版：封面故事 + 一周脉络时间轴 + 深度报道 + 数据版 + 落地对照 + 下周优先级 | `weekly-update-summary/reference/report-template-html.html` | 知识库「周报知识库」（md 底稿仍落 `doc/report.YYYY-WXX.md`） |

判定口诀：**纸墨基因认出出版社，身份色和刊头认出是哪份刊。** 新增刊物时，先选隐喻和一个不冲突的身份色，再复用共享基因，禁止从零起一套风格。

---

## 三、兼容红线（改皮不改骨）

1. **验收 HTML 模板契约不许动**：`data-template="map-acceptance-interactive-html-v2"`、`map-acceptance-template` 标记、结构 class（`layout` / `hero` / `evidence-nav` / `reportBody`）被 `cds/src/routes/reports.ts::validateAcceptanceHtmlTemplate` 与 `scripts/test-acceptance-archive-report-gates.py` 双重校验——皮肤重设计只改 CSS 与装饰性结构，改完必跑 gate 测试。
2. **内容分层权重不随皮肤变**：日报纪律 1（新增多讲）、周报纪律 5（数字来自 git）、验收标准 v2（证据闭环）都在各自 SKILL.md，模板只管「长什么样」。
3. **发布校验同一口井**：知识库刊物统一走 `daily-report-summary/reference/publish.py`（周报用 `--store 周报知识库 --kind weekly-report`），自包含/禁脚本/viewport 校验不许旁路。

---

## 四、验收报告：看图优先

读者打开验收报告是来看图的。生成器是 `create-visual-test-to-kb/scripts/archive_report.py :: build_interactive_html`，每日巡检用同一版式，只换名称。

1. **首屏只有两样**：结论（通过与否、一句大白话、需要你决定的事）和一张大图。1440×900 和 390×844 打开都不用滚动就看得到图。
2. **有问题的图排第一**：大图默认停在第一张不通过或有风险的图，没有问题才停在图 01。
3. **换图不离开原位**：右侧点缩略图、左右方向键、手机左右滑都只换大图；点正文里的图号就地放大。
4. **其余往下放**：问题和未覆盖项紧跟在大图下面；「完整记录」里不属于结论的章节默认收成一行标题。
5. **不要刊物装饰**：没有刊头、期号、印章、刊徽、硬投影和深色侧栏，颜色只用来说状态，跟随系统深浅。

守卫：`scripts/test-acceptance-archive-report-gates.py` 查首屏顺序和结构，`verify-open.mjs` 在真页面里逐张点右侧的图、核对大图换成同一张。

## 历史背景

2026-07-07 用户提出：四种汇报产物风格割裂——日报（报纸版）最佳、周报还是裸 md、验收报告"凑合"、每日视觉验收"复杂但不美观"；要求做视觉统一或个性化设定，且不希望把日报风格原样复制到每种报告，移动端也要可见。本规则把「一社四刊」的方案固化：共享纸墨基因保统一，一刊一色一版式保个性。

2026-12-04 用户反馈：「每次看到那个报纸的验收报告就头疼，我想看个图吧，要滑啊滑啊，经常被一堆的无效信息遮住了眼睛」。实测同一份内容，旧版在手机上要滑过 2600 多像素才见到第一张图。验收报告从此退出刊系，改为第四节的看图优先。
