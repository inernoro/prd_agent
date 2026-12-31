## 先选页面骨架

三种骨架够用大多数页面。正式例子可以直接打开看，起步代码在 `.claude/skills/map-design/starter/`。

| 这页用来做什么 | 骨架 | 正式例子 |
|---|---|---|
| 找一条东西、处理一批东西 | 列表页：一行页头，一行查找和筛选，列表铺在页面上 | 产品评审、快捷指令、数据分享 |
| 挑一个对象，然后看或改它 | 左右两栏：左侧 220px 目录，右侧内容，同一个面 | 知识库、网页托管、系统设置 |
| 看一批图或网页 | 缩略图网格：缩略图自己就是卡片，文字放下面 | 网页托管的资产库 |

## 共用件

| 要放什么 | 用哪个 | 位置 |
|---|---|---|
| 页头 | `PageHeader`（标题、分区、动作）；只有分区没有标题时用 `TabBar` | components/design/PageHeader.tsx、TabBar.tsx |
| 分区、范围、排序、视图切换 | `SegmentPills`；放进卡片头部时加 `dense` | components/design/SegmentPills.tsx |
| 查找框 | `SearchField` | components/design/ListPage.tsx |
| 列表行 | `ListRow`：标题、第二行补充信息、右侧状态 | components/design/ListPage.tsx |
| 空状态 | `EmptyState`：说清为什么空、下一步做什么 | components/design/ListPage.tsx |
| 翻页 | `Pager` | components/design/ListPage.tsx |
| 侧栏宽度 | 右侧栏用 `SidebarResizeHandle`。问答用 `ReaderResizeHandle` 和 `useReaderSidebar` 复用网页、知识库的宽度偏好 | components/ui/SidebarResizeHandle.tsx、components/context-ask/ReaderSidebar.tsx |
| 按钮 | `Button`：primary、secondary、ghost、danger | components/design/Button.tsx |
| 状态小标 | `Badge` | components/design/Badge.tsx |
| 排序、卡片尺寸这类偶尔才改的 | `ToolbarPopover` 加 `ListDisplayOptions` | components/design/ |
| 页面里的一段内容 | `GlassCard` 不加参数：没有底、没有边，直接写在纸面上；里面再放一层就是一块浅底 | components/design/GlassCard.tsx |
| 知识库等可操作内容卡 | `GlassCard interactive` 和 `Surface variant="interactive"` 共用无描边底色。保留卡片间的留白，选中和拖放时才强调边缘。弹窗和浮层加 `floating` | components/design/GlassCard.tsx |
| 弹窗、手机底部面板 | `Dialog`、`BottomSheet`、`ResponsiveDialog` | components/ui/ |
| 加载 | `MapSpinner`、`MapSectionLoader` | components/ui/VideoLoader.tsx |
| 模型调用 | `MapSectionLoader` 配合流式内容、阶段进度与预计耗时，避免静止等待（R-08） | components/ui/VideoLoader.tsx |
| 业务请求 | `apiRequest` 传原始对象，按 `res.success` 判断结果，错误读 `res.error?.message` | services/real/apiClient.ts |
| 轻提示 | `toast` | lib/toast |
| 电脑右键、「⋯」和「+」的菜单 | `ContextMenu`，冷门项标 `rare`，删除这类标 `danger` | components/ui/ContextMenu.tsx |
| 手机首页、继续和新建入口 | `HomeIcon`、`AppGrid illustrated`，入口登记在 `lib/mobileEntries.ts` | components/mobile/AppIcon.tsx |
| 手机上弹出几个选项 | `MobileBottomSheet` | components/mobile/MobileBottomSheet.tsx |
| 「谁 做了什么 什么时候」一行 | `PersonLine`，头像没设就用名字第一个字 | components/ui/PersonLine.tsx |
| 知识库新增 | `CreatePaletteFab`，电脑右下角，手机有底栏时交给中央加号 | components/doc-browser/CreatePaletteFab.tsx |
| 通知要不要弹 | `needsAttention` | lib/notificationPresentation.ts |

## 手机页面怎么套用

路径从 `prd-admin/src/` 开始。选最接近的页面，复用原有操作和状态。尺寸由样式和组件维护，下表用于核对效果。

### 先定首屏和动作

| 场景 | 先给用户看什么 | 复用位置 |
|---|---|---|
| 首页 | 继续上次工作、常用入口、最近动态。沿用首页自己的 20px 留白、20px 分组标题、15px 行标题、13px 应用名、12px 辅助字和约 52px 插画。短屏先收间距 | pages/MobileHomePage.tsx、pages/mobile-home/mobile-home.css、assets/shanye/ |
| 知识库 | 列表先看库名和分类，文章数优先于体量。窄卡让操作换位置，纸页按下轻动，整行仍能打开。普通入口走 /document-store，带 store、entry 才定位原文 | pages/document-store/DocumentStorePage.tsx、StoreCardHeading.css、components/design/FolderArtwork.tsx |
| PR 审查、智能体接入 | 首屏先看当前列表或接入状态，创建入口在中央加号。添加 PR 和接入客户端分别直达 /pr-review?create=1、/mcp-console?create=1。消费参数后清除，保留其他参数 | pages/pr-review/MobilePrHeader.tsx、pages/mcp-console/McpConsolePage.tsx、components/mobile/MobileToolShortcuts.tsx |
| 请求日志、团队动态 | 请求先看模型、结果与耗时，点开看明细。本页耗时筛选收起仍显示阈值和命中数。动态先读谁做了什么，时间退一层 | components/llm-logs/MobileLogList.tsx、DurationRuler.tsx、components/ui/PersonLine.tsx |
| 行为洞察、统计与监控 | 先看所选时间内哪些对象需要处理。异常行写清名称、原因和数值，次行保留区分同名项的路径。切换范围后同步更新汇总与明细。全景图按需展开 | ListRow、SegmentPills、MobileBottomSheet，见 R-40、R-42 |
| 网页托管、作品广场 | 让缩略图和名称成为入口。托管资产窄屏可用两列，分区并排，教程与同级入口同行。点搜索再原位展开，不用三排工具占住首屏 | pages/WebPagesPage.tsx、components/web-hosting/、components/design/SegmentPills.tsx |
| 录音 | 手机全屏，磁带、已录时间、状态、波形和按键组成一组，给原文留出滚动空间。保留暂停、继续、标记、复制和结束，上传细节按需看，放弃前确认。电脑可并排看原文 | pages/document-store/RecordAudioSheet.tsx、recording-deck.css、recordingCaptureView.ts |

### 组件和尺寸

| 使用位置 | 共用件 | 套用方法 |
|---|---|---|
| 外壳 | AppShell、useBreakpoint | 工作页左右只留一层 --mobile-padding，通常 10px，宽度不超过 479px 时为 8px。首页和沉浸阅读由内容自身排版 |
| 顶栏 | PageHeader、MobilePageTitle | --mobile-header-height 为 48px，另计顶部安全区。由外壳接管标题与返回时，页内保留操作和可访问标题。桌面保留 34px 工具栏 |
| 导航 | MobileTabBar、useDockLens | --mobile-tab-height 为 70px，另计底部安全区。轨道 58px，图标 21px，中央圆面 42px。视觉尺寸与最小 44px 触区分开 |
| 新增 | MobileCreateSlot、MobileCreateSheet | 接入当前页操作，保留通用创建。首页由 MobileHomeDock 接管本页动作。无底栏的独立页保留自己的入口 |
| 触控与弹层 | MobileBottomSheet | 拖动手柄，内部保留原生滚动。纵向布局中间层用 min-h-0，滚动交给内容层。主体别再叠一层 100vh |
| 应用入口 | HomeIcon、AppGrid illustrated | 同一入口复用 assets/shanye 下的插画。操作图标用 lucide-react，按钮提供可访问名称 |
| 主题 | DaylightSwitch | 轻点或拨动日月切换主题。首页用 compact，设置页保留完整选择。内容页不重复放开关 |
| 文件夹 | FolderArtwork | 真实容器显示分类和内容预览，普通文件与操作不套文件夹。图形只作装饰，点击和焦点交给外层入口 |
| 数值筛选 | DurationRuler | 用 compact 收纳标尺，读数和结果针对同一页。不能只靠颜色或拖动位置表达阈值 |

## 样式类

| 类 | 用在哪 |
|---|---|
| `toolbar-fill` | 页头和筛选行里的输入框、下拉、小按钮：一块浅底，聚焦切白底并显 1px 柔和中性内边 |
| `surface-composer` | 创作类多段输入盒（`--edge-subtle` -> `--edge-focus`），纯内收零裁边 |
| `surface-selectable`、`surface-selectable--soft` | 可选卡片/缩略图/选项，选中态用 `::after` 覆盖式内边 `--edge-selected` / `--edge-selected-soft`，不裁边也不被图片遮挡 |
| `surface-thumb-hover` | 可点击缩略图与附件芯片，悬停柔和明度变化，替代外扩 `hover:ring-2` |
| `toolbar-actions` | 包住页头右侧的按钮，让它们和分段控件等高 |
| `side-nav`、`side-nav-item`、`side-nav-count`、`side-nav-heading` | 左侧目录 |
| `list-row` | 不用 `ListRow` 时的列表行 |
| `site-thumb` | 网页和图片缩略图，外面不再包卡片 |
| `bg-token-nested` 加圆角 12px | 正文里的一块重点 |
| `text-token-primary`、`text-token-secondary`、`text-token-muted` | 三级文字 |
| `doc-row`、`doc-row-slot`、`doc-group-heading` | 文档目录的一行、行右边那一样信息、分组小标题 |
| `filter-chip` | 标签筛选，选中才变色 |
| `menu-item`、`menu-note`、`menu-divider` | 不能用 `ContextMenu` 时的菜单行 |

## 常见的错和改法

| 看到 | 改成 |
|---|---|
| 页头外面有一条带边框和底色的横条 | 去掉横条，页头直接坐在页面上 |
| 图标方块加大标题加一句说明，占三行 | `PageHeader`，说明放进 `description` |
| 下划线页签、描边胶囊 | `SegmentPills` |
| 整页被一张卡片包住，里面又是带框的表格 | 两层都去掉，表格直接铺开 |
| 侧栏有自己的底色和竖线 | `side-nav`，和正文之间留 24px |
| 每个筛选控件各描一圈边 | `toolbar-fill` |
| 空状态画在虚线框里 | `EmptyState` |
| 一行里有图标、彩色标签、日期和徽章 | 只留标题和右边一样信息（R-23） |
| 菜单十几项平铺，彩色图标 | 冷门项标 `rare`，删除标 `danger`，图标不配色（R-20） |
| 页面顶上摆一排不常用的图标 | 收进「⋯」（R-19） |
| 手机上点「新建」却到了列表 | 落地参数直达，用 `useOneShotParam` 接（R-25） |
| 文章里再点知识库仍留在旧文章 | 普通入口清掉详情参数，「继续」与分享链接保留目标（R-25） |
| 首页应用又变成彩色方块和白色线条 | 用 `AppGrid illustrated`，检查入口键与山野插画映射（R-26） |
| 顶部两个标题、底部两颗加号 | 标题交给 `MobilePageTitle`，创建动作交给 `MobileCreateSlot`（R-24、R-33） |
| 只有在卡片之间才能上下滑 | 检查手势捕获和滚动容器，拖动限制在手柄，给竖滑留路（R-35） |
| 手机上把电脑弹窗缩小了用 | 选项用底部面板，填写用整页（R-28） |
| 热力图只剩色块，折线只在悬停时给数值 | 首屏给出异常和可比较的读数。点选或列表可达同一对象，图保留分布和趋势。缩短标签前确认同前缀项仍能区分（R-40） |
| 页面没有横滚，输入框、列名或菜单却少一截 | 检查最近一层的可用宽度、固有最小宽度和弹出方向。先收低频操作，再让次要字段换行。不要靠裁掉内容或缩小整页过关（R-41） |
| 按钮看得见却点到邻项 | 收起重复操作，给可点行留完整触区。实点最窄处与末行，检查底栏、浮球和同层透明热区（R-35、R-41） |
| 输入盒、搜索框聚焦画外扩 box-shadow 环或粗彩框，被滚动容器裁成断边 | 改用框架原语 `.surface-composer`、`toolbar-fill` 或 `--edge-focus`（纯内收，零外扩） |
| 卡片、缩略图选中态或悬停用 `shadow-[0_0_0_2px_...]`、`hover:ring-2`、`hover:border-[var(--border-focus)]` | 选中态用 `.surface-selectable`（`::after` 内边 `--edge-selected`），悬停用 `.hover-bg-soft` / `.surface-thumb-hover`，不画彩边不外扩 |
| 点开用户头像菜单或弹窗时，关闭按钮 ×、头像或弹层外框误亮绿框 | 遵守全局鼠键分离（data-focus-modality），弹层容器不画焦点框，仅键盘 Tab 导航时显示内收焦点线（R-11） |
| 页面看着冷清 | 用 `PersonLine` 露出人和刚发生的事，不加大图、排行和彩色大卡 |
