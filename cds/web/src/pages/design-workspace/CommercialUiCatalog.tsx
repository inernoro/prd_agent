import { useMemo, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowUpDown,
  Bell,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Command,
  FileText,
  Home,
  Info,
  Layers,
  Minus,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { DesignFrameworkProfile } from '../../../../src/shared/design-framework-profile';

export type CommercialUiCategoryKey =
  | 'general'
  | 'navigation'
  | 'form'
  | 'display'
  | 'query'
  | 'feedback';

export interface CommercialCategoryMeta {
  id: CommercialUiCategoryKey;
  no: string;
  label: string;
  enLabel: string;
  desc: string;
}

export const COMMERCIAL_UI_CATEGORIES: CommercialCategoryMeta[] = [
  {
    id: 'general',
    no: '01',
    label: '通用动作',
    enLabel: 'General & Actions',
    desc: '按钮全尺寸变体、图标角标钮、拆分按钮、分段器、下拉菜单与吸底主操作栏',
  },
  {
    id: 'navigation',
    no: '02',
    label: '导航外壳',
    enLabel: 'Navigation & Shell',
    desc: '应用顶栏、主导航轨/五槽底栏、面包屑、计数页签、三层表面卡片与手风琴容器',
  },
  {
    id: 'form',
    no: '03',
    label: '表单录入',
    enLabel: 'Data Entry & Forms',
    desc: '校验输入框、搜索扫码框、单选后果卡、半选复选组、拨动开关、步进器、下拉选择与九宫格上传',
  },
  {
    id: 'display',
    no: '04',
    label: '数据展示',
    enLabel: 'Data Display & Cards',
    desc: '三态业务对象卡、下一步焦点卡、键值核验表、可排序数据表、指标微图卡、语义胶囊与审计时间轴',
  },
  {
    id: 'query',
    no: '05',
    label: '筛选命令',
    enLabel: 'Filtering & Command',
    desc: '多维筛选排序栏、快捷状态胶囊流与 Ctrl+K 全局命令速查面板',
  },
  {
    id: 'feedback',
    no: '06',
    label: '反馈浮层',
    enLabel: 'Feedback & Overlays',
    desc: '三级语义通知横幅、底部抽屉/模态框、危险二次确认、可撤销轻提示、多步进度条与脉冲骨架气泡',
  },
];

export interface CommercialComponentDef {
  id: string;
  category: CommercialUiCategoryKey;
  title: string;
  codeName: string;
  variantsSummary: string;
  contract: string;
}

export const COMMERCIAL_COMPONENT_DEFS: CommercialComponentDef[] = [
  // 01 通用动作 (6)
  {
    id: 'C-01',
    category: 'general',
    title: '按钮全变体与尺寸阶梯',
    codeName: 'Button',
    variantsSummary: 'Primary / Secondary / Danger / Outline / Disabled / Link · SM 32 / MD 40 / LG 48',
    contract: '每屏至多 1 枚实心品牌主按钮；触控端最小热区 >= 2.75rem (44pt)，桌面端 >= 2rem (32pt)，禁用态须附原因提示。',
  },
  {
    id: 'C-02',
    category: 'general',
    title: '图标按钮与未读角标钮',
    codeName: 'IconButton',
    variantsSummary: 'Ghost / Outlined / BrandTinted · 圆形或同心圆角 + 数字角标',
    contract: '纯图标按钮必须具备明确 aria-label 与 title；未读角标仅对需人工介入的待办着色。',
  },
  {
    id: 'C-03',
    category: 'general',
    title: '组合按钮与拆分下拉钮',
    codeName: 'SplitButton',
    variantsSummary: '主执行动作 + 右侧更多变体触发器 · 等高共享描边',
    contract: '左侧承载 90% 高频默认动作，右侧折叠低频派生动作（如导出格式或签收并打印），避免平铺按钮群。',
  },
  {
    id: 'C-04',
    category: 'general',
    title: '分段视图切换器',
    codeName: 'SegmentedControl',
    variantsSummary: '2–4 项同级视图或密度胶囊 · aria-pressed 实时联动',
    contract: '仅用于同层视图/密度/底色即时切换，不触发路由跳转或未保存表单丢失。',
  },
  {
    id: 'C-05',
    category: 'general',
    title: '下拉动作菜单浮层',
    codeName: 'DropdownMenu',
    variantsSummary: '分组标题 + 快捷键提示 + 分割线 + 底部红字高危项',
    contract: '菜单项不超过 7 项；破坏性操作固定置于底部分割线下方并以语义红呈现，支持 Esc 收起。',
  },
  {
    id: 'C-06',
    category: 'general',
    title: '吸底与吸顶主操作栏',
    codeName: 'StickyActionBar',
    variantsSummary: '单主钮 / 1:1.5 次主双钮 / 汇总指标确认底栏',
    contract: '长滚页面或抽屉底部锁定操作栏须预留安全区底距，左侧回显已选汇总，右侧放置唯一推进主按钮。',
  },

  // 02 导航外壳 (6)
  {
    id: 'C-07',
    category: 'navigation',
    title: '应用顶栏与工位上下文条',
    codeName: 'TopAppBar',
    variantsSummary: '系统徽标 + 当前位置面包屑 + 环境/信号状态胶囊',
    contract: '高度锁死（桌面 2.125–2.75rem / 移动 3rem），顶栏只展示当前位置与关键环境状态，禁止堆砌次级按钮。',
  },
  {
    id: 'C-08',
    category: 'navigation',
    title: '主导航轨与五槽底部标签栏',
    codeName: 'PrimaryNavShell',
    variantsSummary: '桌面极简侧栏图标轨 / 移动拇指区五槽 TabBar',
    contract: '所有业务页挂载于正式壳体之内，严禁在业务子页面内部嵌套第二条全局侧边栏或底栏。',
  },
  {
    id: 'C-09',
    category: 'navigation',
    title: '层级面包屑与返回导航',
    codeName: 'BreadcrumbTrail',
    variantsSummary: '上级可点跳链 + 当前页深色锚点（最多 3 级）',
    contract: '面包屑只显示到当前位置并保留一键回退上级列表，不重复堆叠系统宣传副标题。',
  },
  {
    id: 'C-10',
    category: 'navigation',
    title: '下划线页签与计数胶囊',
    codeName: 'UnderlineTabs',
    variantsSummary: '编号前缀 + 激活品牌底线 + 中性数字计数标',
    contract: '页签切换须同步 URL 查询参数以支持深链分享与刷新保态；计数徽标保持中性低噪。',
  },
  {
    id: 'C-11',
    category: 'navigation',
    title: '表面卡片与三层明度容器',
    codeName: 'SurfaceElevation',
    variantsSummary: 'Sunken 沉底画布 / Base 主工作面 / Raised 浮起卡片',
    contract: '依靠三层表面明度与 1px 细线建立秩序，一个容器最多一圈边，严禁三层灰框套娃。',
  },
  {
    id: 'C-12',
    category: 'navigation',
    title: '渐进折叠抽屉与手风琴',
    codeName: 'AccordionDrawer',
    variantsSummary: '单行摘要头 + 计数标签 + 按需展开详情体',
    contract: '次级审计参数、代码映射与长篇说明默认收起于手风琴抽屉，保持首屏主任务零干扰。',
  },

  // 03 表单录入 (8)
  {
    id: 'C-13',
    category: 'form',
    title: '标准文本与校验输入框',
    codeName: 'TextInput',
    variantsSummary: 'Default / BrandFocus / Error直白提示 / ReadOnlyMono',
    contract: '校验失败必须在输入框正下方直白说明如何修正（如“请输入末 4 位数字”），禁止仅把边框变红。',
  },
  {
    id: 'C-14',
    category: 'form',
    title: '搜索与扫码复合输入框',
    codeName: 'SearchScanInput',
    variantsSummary: '前置检索图标 + 一键清空 + 扫码/快捷键尾标',
    contract: '输入即时过滤或回车检索均须提供清空重置钮；工业移动场景右侧直连激光/摄像头扫码触发。',
  },
  {
    id: 'C-15',
    category: 'form',
    title: '大热区单选与后果选项卡片',
    codeName: 'RadioOptionCard',
    variantsSummary: '标题 + 后果副文案 · 常规品牌选中框 / 破坏性红框',
    contract: '选项 <= 4 且含业务后果差异时优先采用大热区选项卡片，替代需要二次点开的窄小原生下拉。',
  },
  {
    id: 'C-16',
    category: 'form',
    title: '复选框组与半选批量列',
    codeName: 'CheckboxGroup',
    variantsSummary: 'Unchecked / Indeterminate 半选横杠 / Checked 品牌对勾',
    contract: '表格或清单批量操作头必须支持半选（Indeterminate）状态，整行热区可点。',
  },
  {
    id: 'C-17',
    category: 'form',
    title: '即时生效拨动开关行',
    codeName: 'ToggleSwitch',
    variantsSummary: '左标题与生效说明 + 右侧双态圆滑开关（role="switch"）',
    contract: '仅用于无需点「保存」即可立即生效的布尔开关；需随表单统一提交的勾选项一律使用 Checkbox。',
  },
  {
    id: 'C-18',
    category: 'form',
    title: '防误触数量步进器',
    codeName: 'QuantityStepper',
    variantsSummary: '加减物理大键 + 极值禁用 + 等宽千分位数值',
    contract: '触达上下限时自动禁用对应加减钮，中间数值采用 tabular-nums 等宽字体防止跳动。',
  },
  {
    id: 'C-19',
    category: 'form',
    title: '下拉选择器与选项面板',
    codeName: 'SelectPicker',
    variantsSummary: '触发框不换行省略 + 弹层当前项品牌对勾高亮',
    contract: '触发按钮文本严禁竖排折行（white-space: nowrap）；弹层须自动避让视口右缘与底缘。',
  },
  {
    id: 'C-20',
    category: 'form',
    title: '多行备注与九宫格取证上传',
    codeName: 'EvidenceUploader',
    variantsSummary: '字数上限备注框 + 缩略图移除角标 + 虚线补拍/上传格',
    contract: '支持弱网本地缓存缩略图与单张删除重传，实时回显当前已传张数与上限（如 2/4）。',
  },

  // 04 数据展示 (7)
  {
    id: 'C-21',
    category: 'display',
    title: '三态核心业务对象与单据卡',
    codeName: 'ObjectTaskCard',
    variantsSummary: '待办常态 / 异常琥珀警示态 / 已归档绿标态',
    contract: '每张卡片聚焦不超过 4 个核心锚点（标题/单号、状态胶囊、主指标、时间或下一步提示）。',
  },
  {
    id: 'C-22',
    category: 'display',
    title: '下一步焦点指引大卡',
    codeName: 'NextStepFocusCard',
    variantsSummary: '焦点色左竖条 + 双指标对比面板 + 行动指引块',
    contract: '置顶回答用户「当前最该处理哪一单、为什么、点哪里完成」，消除进页迷茫。',
  },
  {
    id: 'C-23',
    category: 'display',
    title: '键值核验描述列表',
    codeName: 'DescriptionList',
    variantsSummary: '固定宽灰标签列 + 右侧高对比正文与等宽标识列',
    contract: '单号、Commit SHA、TraceId 与金额数字统一启用等宽字体，支持长串安全换行不撑破容器。',
  },
  {
    id: 'C-24',
    category: 'display',
    title: '高密可排序数据表格',
    codeName: 'SortableDataTable',
    variantsSummary: '细线固定表头 + 列排序切换 + 右对齐等宽数值列',
    contract: '桌面宽表支持列排序与行悬停高亮；手机窄屏须转为局部横滑容器或单列对象卡，严禁挤压竖排。',
  },
  {
    id: 'C-25',
    category: 'display',
    title: '核心指标统计与微缩趋势卡',
    codeName: 'KpiStatCard',
    variantsSummary: '大字主指标 + 语义环比胶囊 + 7 段柱状微缩分布图',
    contract: '拿不到的指标显示破折号「—」而非伪造 0；柱状微图统一走品牌主色透明度阶梯。',
  },
  {
    id: 'C-26',
    category: 'display',
    title: '状态胶囊、约束标与身份芯片',
    codeName: 'StatusAndRoleBadge',
    variantsSummary: 'Info / Ok / Warn / Danger / Neutral + 严格/标准/宽松标',
    contract: '纯状态胶囊不得设置 hover 手型或可聚焦 tabIndex，与可点击筛选胶囊严格区分视觉形态。',
  },
  {
    id: 'C-27',
    category: 'display',
    title: '操作审计时间轴',
    codeName: 'AuditTimeline',
    variantsSummary: '纵向时间轴节点 + 真人/智能体身份徽标 + 动作回执',
    contract: '时间节点按倒序或流转序清晰串联，明确区分真人操作与自动化智能体操作署名。',
  },

  // 05 筛选命令 (3)
  {
    id: 'C-28',
    category: 'query',
    title: '多维筛选与排序工具栏',
    codeName: 'FilterSortBar',
    variantsSummary: '多维下拉触发器 + 已激活条件回显芯片 + 一键清除',
    contract: '存在任何非默认筛选条件时必须显式展示激活芯片与「清除筛选」直达出口，防假空态误导。',
  },
  {
    id: 'C-29',
    category: 'query',
    title: '快捷状态胶囊筛选流',
    codeName: 'QuickFilterPills',
    variantsSummary: '全部 / 待处理 / 异常 / 已完结 · 品牌实心或描边激活态',
    contract: '高频状态切换直接平铺为单行胶囊流，省去「点开下拉再选一项」的多余点击。',
  },
  {
    id: 'C-30',
    category: 'query',
    title: '全局命令速查面板',
    codeName: 'CommandPalette',
    variantsSummary: 'Ctrl/Cmd + K 搜索头 + 键盘高亮行 + 快捷键尾标',
    contract: '支持模糊搜索跨模块页面、近期单据与高频动作，上下方向键切换焦点、Enter 直达。',
  },

  // 06 反馈浮层 (6)
  {
    id: 'C-31',
    category: 'feedback',
    title: '三级语义内联通知横幅',
    codeName: 'InlineNoticeBanner',
    variantsSummary: 'Info 提示 / Warn 弱网或风险 / Danger 阻断告警',
    contract: '横幅文案必须包含「发生了什么 + 用户下一步能做什么」，严禁抛出原始异常类名。',
  },
  {
    id: 'C-32',
    category: 'feedback',
    title: '底部抽屉与居中模态对话框',
    codeName: 'SheetAndModal',
    variantsSummary: '固定标题关闭头 + 90dvh 上限独立滚动体 + 固定确认底栏',
    contract: '高内容弹窗必须锁定头部与底栏操作区仅让中间体滚动，杜绝用户拉到底才看得到确认钮。',
  },
  {
    id: 'C-33',
    category: 'feedback',
    title: '破坏性操作二次确认弹窗',
    codeName: 'DestructiveConfirm',
    variantsSummary: '警示图标 + 具体影响对象说明 + 取消与红色实心确认双钮',
    contract: '删除、吊销、整托拒收或归档操作必须点名具体影响范围，默认键盘焦点落在安全的「取消」钮。',
  },
  {
    id: 'C-34',
    category: 'feedback',
    title: '悬浮轻提示与可撤销回执',
    codeName: 'FloatingToastPill',
    variantsSummary: '高对比深底胶囊 + 成功对勾 + 可选「撤销」动作链',
    contract: '非阻断写操作成功后展示 3–5 秒轻提示回执，不遮挡底部主操作按钮热区。',
  },
  {
    id: 'C-35',
    category: 'feedback',
    title: '多步任务进度追踪条',
    codeName: 'StepProgressTracker',
    variantsSummary: '当前激活品牌圆标 / 已完成语义绿勾 / 待执行中性圆标',
    contract: '超过 2 秒的链路操作或分步向导须实时高亮当前阶段与已完成节点，禁止空白等待。',
  },
  {
    id: 'C-36',
    category: 'feedback',
    title: '脉冲加载骨架与解释气泡',
    codeName: 'SkeletonAndPopover',
    variantsSummary: '等比例卡片脉冲骨架屏 + 术语/口径悬停解释浮层',
    contract: '首屏拉取数据采用与真实布局同构的脉冲骨架占位，避免加载完发生剧烈版面跳动（CLS）。',
  },
];

function CommercialSpecimenStage({
  def,
  profile,
  stageTheme,
}: {
  def: CommercialComponentDef;
  profile: DesignFrameworkProfile;
  stageTheme: 'light' | 'dark';
}) {
  const btnSpec = profile.componentSpecimens.find(s => s.kind === 'button')?.buttonData;
  const cardSpec = profile.componentSpecimens.find(s => s.kind === 'object-card')?.objectCards;
  const nextSpec = profile.componentSpecimens.find(s => s.kind === 'next-step-card')?.nextStepData;
  const fieldSpec = profile.componentSpecimens.find(s => s.kind === 'field-row')?.fieldRows;
  const optSpec = profile.componentSpecimens.find(s => s.kind === 'option-cards')?.optionCardsData;
  const stepSpec = profile.componentSpecimens.find(s => s.kind === 'step-progress')?.stepProgressData;

  const [seg, setSeg] = useState<'a' | 'b' | 'c'>('a');
  const [tabIdx, setTabIdx] = useState(0);
  const [accOpen, setAccOpen] = useState(true);
  const [inputVal, setInputVal] = useState(nextSpec?.codeId || 'LB-202612-8841');
  const [queryVal, setQueryVal] = useState('8841');
  const [radioChoice, setRadioChoice] = useState<'a' | 'b'>('a');
  const [checks, setChecks] = useState<[boolean, boolean]>([true, false]);
  const [sw1, setSw1] = useState(true);
  const [sw2, setSw2] = useState(false);
  const [qty, setQty] = useState(12);
  const [selOpen, setSelOpen] = useState(false);
  const [selVal, setSelVal] = useState(profile.livePreview.railItems[0] || '默认视图');
  const [uploads, setUploads] = useState<string[]>(['凭证 01', '凭证 02']);
  const [sortAsc, setSortAsc] = useState(false);
  const [pillFilter, setPillFilter] = useState<'all' | 'todo' | 'warn'>('todo');
  const [splitOpen, setSplitOpen] = useState(false);

  const primaryText = btnSpec?.primaryLabel ?? profile.livePreview.primaryCta ?? '确认执行';
  const secondaryText = btnSpec?.secondaryLabel ?? '暂存草稿';
  const dangerText = btnSpec?.dangerSolidLabel ?? '确认驳回';

  return (
    <div className="fw2-comp-stage" data-authentic="true" data-stage-theme={stageTheme}>
      {def.id === 'C-01' && (
        <>
          <div className="fw2-btn-row">
            <button type="button" className="fw2-brand-btn">
              {primaryText}
            </button>
            <button type="button" className="fw2-sec-btn">
              {secondaryText}
            </button>
            <button type="button" className="fw2-danger-btn">
              {dangerText}
            </button>
          </div>
          <div className="fw2-btn-row">
            <button type="button" className="fw2-danger-outline-btn" style={{ minHeight: '1.875rem', fontSize: '0.75rem' }}>
              SM 2rem
            </button>
            <button type="button" className="fw2-sec-btn" disabled>
              禁用锁止态
            </button>
            <button type="button" className="fw2-text-link-btn">
              文字辅助链
            </button>
          </div>
        </>
      )}

      {def.id === 'C-02' && (
        <div className="fw2-btn-row">
          <button type="button" className="fw2-ui-icon-btn" aria-label="全局检索">
            <Search size={15} />
          </button>
          <button type="button" className="fw2-ui-icon-btn" data-tinted="true" aria-label="待办提醒">
            <Bell size={15} />
            <span className="fw2-ui-badge-dot">3</span>
          </button>
          <button type="button" className="fw2-ui-icon-btn" aria-label="筛选参数">
            <SlidersHorizontal size={15} />
          </button>
          <button type="button" className="fw2-ui-icon-btn" disabled aria-label="已锁定设置">
            <Settings size={15} />
          </button>
        </div>
      )}

      {def.id === 'C-03' && (
        <div style={{ display: 'grid', gap: '0.4375rem' }}>
          <div className="fw2-ui-split-group">
            <button type="button" className="fw2-brand-btn fw2-ui-split-main">
              {primaryText}
            </button>
            <button
              type="button"
              className="fw2-brand-btn fw2-ui-split-caret"
              aria-label="展开派生动作"
              aria-expanded={splitOpen}
              onClick={() => setSplitOpen(v => !v)}
            >
              <ChevronDown size={14} />
            </button>
          </div>
          {splitOpen && (
            <div className="fw2-ui-menu-box">
              <div className="fw2-ui-menu-item">执行并复制回执深链</div>
              <div className="fw2-ui-menu-item">执行并导出 PDF 凭证</div>
            </div>
          )}
        </div>
      )}

      {def.id === 'C-04' && (
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <div className="fw2-seg" role="group" aria-label="商业组件分段切换">
            <button type="button" aria-pressed={seg === 'a'} onClick={() => setSeg('a')}>
              紧凑密度
            </button>
            <button type="button" aria-pressed={seg === 'b'} onClick={() => setSeg('b')}>
              标准视图
            </button>
            <button type="button" aria-pressed={seg === 'c'} onClick={() => setSeg('c')}>
              大字户外
            </button>
          </div>
          <small className="dw-muted">当前选中：{seg === 'a' ? '紧凑高密表' : seg === 'b' ? '标准阅读卡片' : '户外大字强对比'}</small>
        </div>
      )}

      {def.id === 'C-05' && (
        <div className="fw2-ui-menu-box">
          <div className="fw2-ui-menu-item">
            <span>查看关联版本记录</span>
            <kbd>G H</kbd>
          </div>
          <div className="fw2-ui-menu-item">
            <span>复制标准脚手架命令</span>
            <kbd>Ctrl C</kbd>
          </div>
          <div className="fw2-ui-menu-sep" />
          <div className="fw2-ui-menu-item" data-danger="true">
            <span>归档并吊销外链令牌</span>
            <kbd>Del</kbd>
          </div>
        </div>
      )}

      {def.id === 'C-06' && (
        <div className="fw2-mini-obj" style={{ gap: '0.4375rem' }}>
          <div className="fw2-mini-obj-mid" style={{ fontSize: '0.75rem' }}>
            <span className="dw-muted">本批已核验汇总</span>
            <strong className="fw2-mono">12 / 12 项就绪</strong>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.6fr', gap: '0.4375rem' }}>
            <button type="button" className="fw2-sec-btn">
              {secondaryText}
            </button>
            <button type="button" className="fw2-brand-btn">
              {primaryText}
            </button>
          </div>
        </div>
      )}

      {def.id === 'C-07' && (
        <div className="fw2-mini-obj" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <div className="fw2-btn-row" style={{ gap: '0.375rem' }}>
            <span className="fw2-pcard-no" style={{ width: '1.25rem', height: '1.25rem', fontSize: '0.6875rem' }}>
              {profile.systemName.slice(0, 1)}
            </span>
            <strong style={{ fontSize: '0.7813rem' }}>{profile.livePreview.topBarBreadcrumb}</strong>
          </div>
          <span className="fw2-stag" data-tone="ok">
            在线就绪
          </span>
        </div>
      )}

      {def.id === 'C-08' && (
        <div className="fw2-ui-nav-bar">
          {(profile.livePreview.railItems.length ? profile.livePreview.railItems.slice(0, 4) : ['工作台', '待办', '核验', '我的']).map(
            (nav: string, idx: number) => (
              <button
                key={nav}
                type="button"
                className="fw2-ui-nav-tab"
                data-active={tabIdx === idx ? 'true' : undefined}
                onClick={() => setTabIdx(idx)}
              >
                {idx === 0 ? <Home size={13} /> : idx === 1 ? <Layers size={13} /> : idx === 2 ? <FileText size={13} /> : <Settings size={13} />}
                <span>{nav}</span>
              </button>
            ),
          )}
        </div>
      )}

      {def.id === 'C-09' && (
        <nav className="fw2-ui-breadcrumb" aria-label="层级面包屑标本">
          <span>{profile.systemName}</span>
          <ChevronRight size={13} />
          <span>规范工作台</span>
          <ChevronRight size={13} />
          <strong>当前单据详情</strong>
        </nav>
      )}

      {def.id === 'C-10' && (
        <div className="fw2-ui-underline-tabs" role="tablist">
          {['00 概览', '01 规则', '02 待办'].map((label, idx) => (
            <button
              key={label}
              type="button"
              role="tab"
              aria-selected={tabIdx === idx}
              className="fw2-ui-utab"
              data-active={tabIdx === idx ? 'true' : undefined}
              onClick={() => setTabIdx(idx)}
            >
              <span>{label}</span>
              {idx === 2 && <em className="fw2-ui-count-pill">4</em>}
            </button>
          ))}
        </div>
      )}

      {def.id === 'C-11' && (
        <div className="fw2-ui-elev-sunken">
          <small className="dw-muted">Sunken 画布底</small>
          <div className="fw2-ui-elev-base">
            <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Base 主工作面</span>
            <div className="fw2-ui-elev-raised">Raised 浮起焦点卡片（最多一圈细边）</div>
          </div>
        </div>
      )}

      {def.id === 'C-12' && (
        <div className="fw2-mini-obj" style={{ padding: 0, overflow: 'hidden' }}>
          <button
            type="button"
            className="fw2-ui-acc-head"
            aria-expanded={accOpen}
            onClick={() => setAccOpen(v => !v)}
          >
            <span>底层令牌与审计回执参数</span>
            <ChevronDown size={14} style={{ transform: accOpen ? 'rotate(180deg)' : undefined }} />
          </button>
          {accOpen && (
            <div style={{ padding: '0.5rem 0.6875rem', fontSize: '0.75rem', borderTop: '1px solid var(--fw-stage-line)' }}>
              默认收拢次级技术字段，点击按需渐进披露，保持主界面零噪音。
            </div>
          )}
        </div>
      )}

      {def.id === 'C-13' && (
        <div style={{ display: 'grid', gap: '0.4375rem' }}>
          <input
            className="fw2-ui-input"
            aria-label="标准文本输入标本"
            value={inputVal}
            onChange={e => setInputVal(e.target.value)}
          />
          <input
            className="fw2-ui-input"
            data-error="true"
            aria-label="错误态输入标本"
            readOnly
            value="尾号少 1 位"
          />
          <small style={{ color: 'var(--fw-danger)', fontSize: '0.7188rem', fontWeight: 600 }}>
            请补齐单号末尾 4 位核验数字（例如 8841）
          </small>
        </div>
      )}

      {def.id === 'C-14' && (
        <div className="fw2-ui-search-wrap">
          <Search size={14} />
          <input
            aria-label="搜索与扫码输入标本"
            value={queryVal}
            placeholder="搜单号、分支或按扫码键..."
            onChange={e => setQueryVal(e.target.value)}
          />
          {queryVal && (
            <button type="button" className="fw2-ui-clear-btn" aria-label="清空搜索" onClick={() => setQueryVal('')}>
              <X size={12} />
            </button>
          )}
          <kbd>Scan</kbd>
        </div>
      )}

      {def.id === 'C-15' && (
        <div className="fw2-opt-list" role="radiogroup" aria-label="单选与后果卡片标本">
          <button
            type="button"
            role="radio"
            className="fw2-opt-card"
            aria-checked={radioChoice === 'a'}
            onClick={() => setRadioChoice('a')}
          >
            <span className="fw2-opt-dot" />
            <span className="fw2-opt-body">
              <strong>{optSpec?.modeChoices[0]?.title ?? '标准推荐路径'}</strong>
              <small>{optSpec?.modeChoices[0]?.desc ?? '保留原快照并自动同步回执'}</small>
            </span>
          </button>
          <button
            type="button"
            role="radio"
            className="fw2-opt-card"
            data-danger="true"
            aria-checked={radioChoice === 'b'}
            onClick={() => setRadioChoice('b')}
          >
            <span className="fw2-opt-dot" />
            <span className="fw2-opt-body">
              <strong>{optSpec?.consequenceChoices[1]?.title ?? '破坏性作废重签'}</strong>
              <small>{optSpec?.consequenceChoices[1]?.desc ?? '原单作废归档且不可恢复'}</small>
            </span>
          </button>
        </div>
      )}

      {def.id === 'C-16' && (
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <button
            type="button"
            className="fw2-ui-check-row"
            onClick={() => {
              const all = checks[0] && checks[1];
              setChecks([!all, !all]);
            }}
          >
            <span
              className="fw2-ui-checkbox"
              data-state={checks[0] && checks[1] ? 'checked' : checks[0] || checks[1] ? 'mixed' : 'off'}
            >
              {checks[0] && checks[1] ? <Check size={11} /> : checks[0] || checks[1] ? <Minus size={11} /> : null}
            </span>
            <strong>全选本批核验项（支持半选态）</strong>
          </button>
          {['外箱条码与批次一致', '封签完好无受潮破损'].map((label, i) => (
            <button
              key={label}
              type="button"
              className="fw2-ui-check-row"
              onClick={() => setChecks(prev => (i === 0 ? [!prev[0], prev[1]] : [prev[0], !prev[1]]))}
            >
              <span className="fw2-ui-checkbox" data-state={checks[i] ? 'checked' : 'off'}>
                {checks[i] && <Check size={11} />}
              </span>
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}

      {def.id === 'C-17' && (
        <div style={{ display: 'grid', gap: '0.4375rem' }}>
          <div className="fw2-ui-switch-row">
            <div>
              <strong>断网自动加密暂存队列</strong>
              <small>恢复信号后后台静默续传</small>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="断网自动加密暂存队列"
              aria-checked={sw1}
              className="fw2-ui-switch"
              onClick={() => setSw1(v => !v)}
            >
              <span />
            </button>
          </div>
          <div className="fw2-ui-switch-row">
            <div>
              <strong>户外强光大字加粗模式</strong>
              <small>字阶整体提升 2px</small>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="户外强光大字加粗模式"
              aria-checked={sw2}
              className="fw2-ui-switch"
              onClick={() => setSw2(v => !v)}
            >
              <span />
            </button>
          </div>
        </div>
      )}

      {def.id === 'C-18' && (
        <div className="fw2-stepper" aria-label="商业目录数量步进器">
          <button type="button" aria-label="减一" disabled={qty <= 0} onClick={() => setQty(v => Math.max(0, v - 1))}>
            <Minus size={15} />
          </button>
          <strong className="fw2-mono">{qty.toLocaleString('zh-CN')} 件</strong>
          <button type="button" aria-label="加一" disabled={qty >= 99} onClick={() => setQty(v => Math.min(99, v + 1))}>
            <Plus size={15} />
          </button>
        </div>
      )}

      {def.id === 'C-19' && (
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <button
            type="button"
            className="fw2-sec-btn"
            style={{ width: '100%', justifyContent: 'space-between' }}
            aria-expanded={selOpen}
            onClick={() => setSelOpen(v => !v)}
          >
            <span>归属模块：{selVal}</span>
            <ChevronDown size={14} />
          </button>
          {selOpen && (
            <div className="fw2-ui-menu-box">
              {(profile.livePreview.railItems.length ? profile.livePreview.railItems.slice(0, 3) : ['核心工作台', '异常处理流', '审计归档']).map(
                (opt: string) => (
                  <button
                    key={opt}
                    type="button"
                    className="fw2-ui-menu-btn"
                    onClick={() => {
                      setSelVal(opt);
                      setSelOpen(false);
                    }}
                  >
                    <span>{opt}</span>
                    {selVal === opt && <Check size={13} style={{ color: 'var(--fw-brand)' }} />}
                  </button>
                ),
              )}
            </div>
          )}
        </div>
      )}

      {def.id === 'C-20' && (
        <div className="fw2-upload-row">
          {uploads.map(item => (
            <div key={item} className="fw2-upload-thumb">
              <span>{item}</span>
              <button
                type="button"
                className="fw2-upload-del"
                aria-label={`移除${item}`}
                onClick={() => setUploads(prev => prev.filter(x => x !== item))}
              >
                <X size={11} />
              </button>
            </div>
          ))}
          {uploads.length < 4 && (
            <button
              type="button"
              className="fw2-upload-add"
              onClick={() => setUploads(prev => [...prev, `凭证 0${prev.length + 1}`])}
            >
              <Camera size={14} />
              <span>补传 {uploads.length}/4</span>
            </button>
          )}
        </div>
      )}

      {def.id === 'C-21' && (
        <>
          {(cardSpec?.slice(0, 2) ?? [
            { title: '核心待办主单 #8841', status: '待核验', tone: 'info' as const, metric: '12 件', progressHint: '刚刚同步' },
            { title: '差异复核单 #8839', status: '少 1 件', tone: 'warn' as const, metric: '19/20', progressHint: '已附 2 图' },
          ]).map(c => (
            <div key={c.title} className="fw2-mini-obj">
              <div className="fw2-mini-obj-top">
                <strong>{c.title}</strong>
                <span className="fw2-stag" data-tone={c.tone}>
                  {c.status}
                </span>
              </div>
              <div className="fw2-mini-obj-mid">
                <span className="fw2-mini-metric">{c.metric}</span>
                <span className="dw-muted">{c.progressHint}</span>
              </div>
            </div>
          ))}
        </>
      )}

      {def.id === 'C-22' && (
        <div className="fw2-next-card">
          <small>当前工位首要焦点</small>
          <strong>{nextSpec?.nextActionTitle ?? '请优先核验当前置顶任务单'}</strong>
          <span className="dw-muted" style={{ fontSize: '0.75rem' }}>
            {nextSpec?.nextActionReason ?? '完成后自动推进至下一待办并生成审计回执'}
          </span>
        </div>
      )}

      {def.id === 'C-23' && (
        <dl className="fw2-field-dl">
          {(fieldSpec?.slice(0, 3) ?? [
            { label: '任务标识', value: 'REQ-202612-8841', mono: true },
            { label: '当前归属', value: profile.systemName },
            { label: '校验摘要', value: 'sha256:5c4d1409', mono: true },
          ]).map(r => (
            <div key={r.label} style={{ display: 'contents' }}>
              <dt>{r.label}</dt>
              <dd className={r.mono ? 'fw2-mono' : undefined}>{r.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {def.id === 'C-24' && (
        <table className="fw2-ui-mini-table">
          <thead>
            <tr>
              <th>标识</th>
              <th>状态</th>
              <th style={{ textAlign: 'right' }}>
                <button type="button" className="fw2-ui-sort-btn" onClick={() => setSortAsc(v => !v)}>
                  耗时 <ArrowUpDown size={11} />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {(sortAsc
              ? [
                  { id: '#8832', st: '已归档', tone: 'ok', ms: '120ms' },
                  { id: '#8841', st: '进行中', tone: 'info', ms: '340ms' },
                ]
              : [
                  { id: '#8841', st: '进行中', tone: 'info', ms: '340ms' },
                  { id: '#8832', st: '已归档', tone: 'ok', ms: '120ms' },
                ]
            ).map(r => (
              <tr key={r.id}>
                <td className="fw2-mono">{r.id}</td>
                <td>
                  <span className="fw2-stag" data-tone={r.tone}>
                    {r.st}
                  </span>
                </td>
                <td className="fw2-mono" style={{ textAlign: 'right' }}>
                  {r.ms}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {def.id === 'C-25' && (
        <div className="fw2-mini-obj" style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' }}>
          <div>
            <small className="dw-muted">{nextSpec?.metricLeftLabel ?? '今日吞吐达成'}</small>
            <div className="fw2-mono" style={{ fontSize: '1.25rem', fontWeight: 750 }}>
              {nextSpec?.metricLeftValue ?? '99.4%'}
            </div>
            <span className="fw2-stag" data-tone="ok">
              达标稳定
            </span>
          </div>
          <div className="fw2-ui-sparkbars" aria-hidden="true">
            {[38, 55, 48, 72, 66, 88, 96].map((h, idx) => (
              <span key={idx} style={{ height: `${Math.round(h * 0.42)}px` }} />
            ))}
          </div>
        </div>
      )}

      {def.id === 'C-26' && (
        <div className="fw2-btn-row">
          <span className="fw2-stag" data-tone="info">
            处理中
          </span>
          <span className="fw2-stag" data-tone="ok">
            已通过
          </span>
          <span className="fw2-stag" data-tone="warn">
            待复核
          </span>
          <span className="fw2-stag" data-tone="danger">
            已阻断
          </span>
          <span className="fw2-ui-role-chip">真人 · 负责人</span>
          <span className="fw2-ui-role-chip" data-agent="true">
            实现智能体
          </span>
        </div>
      )}

      {def.id === 'C-27' && (
        <ul className="fw2-ui-timeline">
          <li>
            <span className="fw2-ui-tl-dot" data-active="true" />
            <div>
              <strong>19:42 · 完成门禁自检并归档回执</strong>
              <small>admin · 校验 SHA 5c4d1409 通过</small>
            </div>
          </li>
          <li>
            <span className="fw2-ui-tl-dot" />
            <div>
              <strong>19:35 · 发起框架规范对齐任务</strong>
              <small>设计智能体 · 绑定 {profile.id}</small>
            </div>
          </li>
        </ul>
      )}

      {def.id === 'C-28' && (
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <div className="fw2-btn-row" style={{ justifyContent: 'space-between' }}>
            <button type="button" className="fw2-sec-btn" style={{ borderColor: 'var(--fw-brand)', color: 'var(--fw-brand)' }}>
              状态：仅看待处理 <ChevronDown size={13} />
            </button>
            <button type="button" className="fw2-sec-btn" aria-label="排序">
              <ArrowUpDown size={13} />
            </button>
          </div>
          <div className="fw2-btn-row">
            <span className="fw2-chip">筛选：待处理 (4)</span>
            <button type="button" className="fw2-text-link-btn">
              清除筛选
            </button>
          </div>
        </div>
      )}

      {def.id === 'C-29' && (
        <div className="fw2-btn-row">
          {(
            [
              { id: 'all', label: '全部 42' },
              { id: 'todo', label: '待处理 4' },
              { id: 'warn', label: '异常 2' },
            ] as const
          ).map(p => (
            <button
              key={p.id}
              type="button"
              className={pillFilter === p.id ? 'fw2-brand-btn' : 'fw2-sec-btn'}
              style={{ borderRadius: '999rem', minHeight: '1.875rem', padding: '0 0.6875rem', fontSize: '0.75rem' }}
              onClick={() => setPillFilter(p.id)}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}

      {def.id === 'C-30' && (
        <div className="fw2-ui-cmdk">
          <div className="fw2-ui-cmdk-head">
            <Command size={13} />
            <span>输入命令或跳转模块...</span>
            <kbd>Ctrl K</kbd>
          </div>
          <div className="fw2-ui-cmdk-row" data-active="true">
            <span>跳转至 {profile.displayTitle} 全屏画板</span>
            <kbd>Enter</kbd>
          </div>
          <div className="fw2-ui-cmdk-row">
            <span>复制智能体接入脚手架命令</span>
            <kbd>C</kbd>
          </div>
        </div>
      )}

      {def.id === 'C-31' && (
        <div style={{ display: 'grid', gap: '0.375rem' }}>
          <div className="fw2-notice" data-tone="info">
            <Info aria-hidden="true" />
            <span>已同步最新色彩令牌，刷新页面即可预览。</span>
          </div>
          <div className="fw2-notice" data-tone="warn">
            <AlertTriangle aria-hidden="true" />
            <span>当前网络较弱，草稿已保存在本机队列。</span>
          </div>
        </div>
      )}

      {def.id === 'C-32' && (
        <div className="fw2-sheet-mini">
          <div className="fw2-sheet-mini-head">
            <span>核验详情抽屉（固定头尾）</span>
            <X size={13} />
          </div>
          <div className="fw2-sheet-mini-scroll">中间独立滚动区（上限 90dvh）</div>
          <div className="fw2-sheet-mini-foot">
            <button type="button" className="fw2-brand-btn" style={{ width: '100%' }}>
              {primaryText}
            </button>
          </div>
        </div>
      )}

      {def.id === 'C-33' && (
        <div className="fw2-mini-obj" style={{ borderColor: 'color-mix(in srgb, var(--fw-danger) 42%, var(--fw-stage-line))' }}>
          <div className="fw2-btn-row" style={{ gap: '0.375rem' }}>
            <AlertOctagon size={15} style={{ color: 'var(--fw-danger)' }} />
            <strong>确认执行不可逆驳回？</strong>
          </div>
          <small className="dw-muted">将通知发起方重新核验，既有历史记录完整保留备查。</small>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.375rem' }}>
            <button type="button" className="fw2-sec-btn">
              取消返回
            </button>
            <button type="button" className="fw2-danger-btn">
              {dangerText}
            </button>
          </div>
        </div>
      )}

      {def.id === 'C-34' && (
        <div style={{ display: 'grid', placeItems: 'center', padding: '0.5rem 0' }}>
          <span className="fw2-toast-pill">
            <Check size={14} /> 已保存变更回执 · <u style={{ cursor: 'pointer', marginLeft: '0.25rem' }}>撤销</u>
          </span>
        </div>
      )}

      {def.id === 'C-35' && (
        <div className="fw2-step-rows">
          <div className="fw2-step-line">
            <span className="fw2-step-dot" data-state="done">
              <Check size={11} />
            </span>
            <span className="dw-muted">{stepSpec?.steps[0] ?? '定位单据'}</span>
            <span className="fw2-step-bar" data-done="true" />
            <span className="fw2-step-dot" data-state="active">
              2
            </span>
            <strong>{stepSpec?.steps[1] ?? '核对要素'}</strong>
            <span className="fw2-step-bar" />
            <span className="fw2-step-dot">3</span>
            <span className="dw-muted">{stepSpec?.steps[2] ?? '归档回执'}</span>
          </div>
        </div>
      )}

      {def.id === 'C-36' && (
        <div style={{ display: 'grid', gap: '0.4375rem' }}>
          <div className="fw2-skel-card" aria-busy="true">
            <span className="fw2-skel-line cds-loading-skeleton-line" style={{ width: '58%' }} />
            <span className="fw2-skel-line cds-loading-skeleton-line" style={{ width: '82%' }} />
          </div>
          <div className="fw2-ui-popover-tip">
            <Clock size={12} /> 指标口径：按服务端落盘回执时间统计 P95 耗时
          </div>
        </div>
      )}
    </div>
  );
}

export function CommercialUiCatalog({
  profile,
  stageTheme,
  onChangeStageTheme,
}: {
  profile: DesignFrameworkProfile;
  stageTheme: 'light' | 'dark';
  onChangeStageTheme: (next: 'light' | 'dark') => void;
}) {
  const [cat, setCat] = useState<'all' | CommercialUiCategoryKey>('all');
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return COMMERCIAL_COMPONENT_DEFS.filter(item => {
      if (cat !== 'all' && item.category !== cat) return false;
      if (!q) return true;
      return (
        item.id.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.codeName.toLowerCase().includes(q) ||
        item.variantsSummary.toLowerCase().includes(q)
      );
    });
  }, [cat, query]);

  const countsByCat = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of COMMERCIAL_UI_CATEGORIES) {
      map[c.id] = COMMERCIAL_COMPONENT_DEFS.filter(d => d.category === c.id).length;
    }
    return map;
  }, []);

  return (
    <div className="fw2-commercial-catalog" data-testid="strict-commercial-catalog">
      <div className="fw2-commercial-toolbar">
        <div className="fw2-ui-search-wrap" style={{ maxWidth: '21rem', flex: '1 1 15rem' }}>
          <Search size={14} />
          <input
            data-testid="strict-catalog-search"
            aria-label="搜索严格模式全量 UI 组件"
            value={query}
            placeholder="搜索 36 项标准 UI 组件名或代码标识..."
            onChange={e => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" className="fw2-ui-clear-btn" aria-label="清空组件搜索" onClick={() => setQuery('')}>
              <X size={12} />
            </button>
          )}
        </div>

        <div className="fw2-btn-row">
          <div className="fw2-seg" role="group" aria-label="组件样张底色">
            <button type="button" aria-pressed={stageTheme === 'light'} onClick={() => onChangeStageTheme('light')}>
              白底实景
            </button>
            <button type="button" aria-pressed={stageTheme === 'dark'} onClick={() => onChangeStageTheme('dark')}>
              深底实景
            </button>
          </div>

          <div className="fw2-seg" role="group" aria-label="售卖级全量组件分类">
            <button type="button" aria-pressed={cat === 'all'} onClick={() => setCat('all')}>
              全部 ({COMMERCIAL_COMPONENT_DEFS.length})
            </button>
            {COMMERCIAL_UI_CATEGORIES.map(c => (
              <button key={c.id} type="button" aria-pressed={cat === c.id} onClick={() => setCat(c.id)}>
                {c.label} ({countsByCat[c.id]})
              </button>
            ))}
          </div>
        </div>
      </div>

      {COMMERCIAL_UI_CATEGORIES.map(group => {
        const items = filtered.filter(d => d.category === group.id);
        if (!items.length) return null;
        return (
          <section key={group.id} className="fw2-sec" aria-label={`${group.no} ${group.label}`}>
            <div className="fw2-sec-head">
              <div>
                <h3 className="fw2-sec-title">
                  {group.no} {group.label} · {group.enLabel} ({items.length})
                </h3>
                <span className="fw2-sec-sub">{group.desc}</span>
              </div>
              <span className="fw2-chip" data-ok="true">
                严格全量标准 · 未列举组件禁私造
              </span>
            </div>

            <div className="fw2-comp-grid">
              {items.map(def => (
                <article
                  key={`${profile.id}-${def.id}`}
                  className="fw2-comp-card"
                  data-commercial-id={def.id}
                  data-commercial-category={def.category}
                >
                  <div className="fw2-comp-head">
                    <h3>
                      <span>
                        <strong className="fw2-mono" style={{ color: 'var(--fw-brand)', marginRight: '0.25rem' }}>
                          {def.id}
                        </strong>
                        {def.title}
                      </span>
                      <code>{def.codeName}</code>
                    </h3>
                  </div>

                  <CommercialSpecimenStage def={def} profile={profile} stageTheme={stageTheme} />

                  <dl className="fw2-comp-spec-open" aria-label={`${def.id} 结构化组件契约`}>
                    <div>
                      <dt>变体</dt>
                      <dd>{def.variantsSummary}</dd>
                    </div>
                    <div>
                      <dt>契约</dt>
                      <dd>{def.contract}</dd>
                    </div>
                  </dl>
                </article>
              ))}
            </div>
          </section>
        );
      })}

      {filtered.length === 0 && (
        <p className="dw-placeholder">
          未在当前框架已列举的 36 项标准 UI 组件中匹配到「{query}」。严格模式下禁止私造未列举组件，请点击顶栏提交「补充框架提议」。
        </p>
      )}
    </div>
  );
}
