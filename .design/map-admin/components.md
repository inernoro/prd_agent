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
| 按钮 | `Button`：primary、secondary、ghost、danger | components/design/Button.tsx |
| 状态小标 | `Badge` | components/design/Badge.tsx |
| 排序、卡片尺寸这类偶尔才改的 | `ToolbarPopover` 加 `ListDisplayOptions` | components/design/ |
| 页面里的一段内容 | `GlassCard` 不加参数：没有底、没有边，直接写在纸面上；里面再放一层就是一块浅底 | components/design/GlassCard.tsx |
| 知识库等可操作内容卡 | `GlassCard interactive` 和 `Surface variant="interactive"` 共用无描边底色。保留卡片间的留白，选中和拖放时才强调边缘。弹窗和浮层加 `floating` | components/design/GlassCard.tsx |
| 弹窗、手机底部面板 | `Dialog`、`BottomSheet`、`ResponsiveDialog` | components/ui/ |
| 加载 | `MapSpinner`、`MapSectionLoader` | components/ui/VideoLoader.tsx |
| 轻提示 | `toast` | lib/toast |
| 右键、「⋯」和「+」的菜单 | `ContextMenu`，冷门项标 `rare`，删除这类标 `danger` | components/ui/ContextMenu.tsx |
| 手机应用图标、四个一行的入口 | `AppIcon`、`AppGrid`，入口登记在 `lib/mobileEntries.ts` | components/mobile/AppIcon.tsx |
| 手机上弹出几个选项 | `MobileBottomSheet` | components/mobile/MobileBottomSheet.tsx |
| 「谁 做了什么 什么时候」一行 | `PersonLine`，头像没设就用名字第一个字 | components/ui/PersonLine.tsx |
| 页面右下角的主按钮 | `CreatePaletteFab` | components/doc-browser/CreatePaletteFab.tsx |
| 通知要不要弹 | `needsAttention` | lib/notificationPresentation.ts |

## 样式类

| 类 | 用在哪 |
|---|---|
| `toolbar-fill` | 页头和筛选行里的输入框、下拉、小按钮：一块浅底，聚焦才出边 |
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
| 手机上把电脑弹窗缩小了用 | 选项用底部面板，填写用整页（R-28） |
| 页面看着冷清 | 用 `PersonLine` 露出人和刚发生的事，不加大图、排行和彩色大卡 |
