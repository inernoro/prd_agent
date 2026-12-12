/* 框架规范完整定义数据集（覆盖四大核心支柱：00 交互原则与信息架构、01 设计规范、02 组件规范、03 通用状态）
 * 严格遵循 G-08 隐私门禁：全部采用虚构项目与 example.invalid 占位，不含任何敏感域名、邮箱或密钥。 */

export type GovernanceTierId = 'strict' | 'standard' | 'loose';

export interface GovernanceTierSpec {
  id: GovernanceTierId;
  name: string;
  tagline: string;
  badgeTone: 'strict' | 'standard' | 'loose';
  uncoveredPolicy: string;
  overridePolicy: string;
  multiFrameworkPolicy: string;
  gatePolicy: string;
  summary: string;
  bullets: string[];
}

export const GOVERNANCE_TIERS: GovernanceTierSpec[] = [
  {
    id: 'strict',
    name: '严格',
    tagline: '完全遵守框架 · 缺项提议不越界',
    badgeTone: 'strict',
    uncoveredPolicy: '严禁私自发明，须提交「补充框架提议」获批合入后再用',
    overridePolicy: '禁止覆盖或微调任何框架令牌、组件尺寸与通用状态',
    multiFrameworkPolicy: '仅限绑定 1 套权威框架',
    gatePolicy: '阻断级门禁：未登记色值、私有覆盖或超纲组件直接驳回',
    summary: '适用于核心控制台、权限与计费底座及多人协作标准模块，保证跨团队零偏差的一致体验。',
    bullets: [
      '100% 复用框架定义的公共壳、色彩字阶令牌、标准组件与 10 种通用状态',
      '遇到框架未覆盖的新交互或新组件时，先发「补充框架提议」扩充框架，不在业务稿越界硬画',
      '程序门禁逐项校验令牌引用与组件解剖规格，零例外放行',
    ],
  },
  {
    id: 'standard',
    name: '标准',
    tagline: '未覆盖允许增补 · 禁覆盖既有框架',
    badgeTone: 'standard',
    uncoveredPolicy: '允许在模块内增补专属组件，自动记入「模块增补清单」',
    overridePolicy: '禁止覆盖框架已定义的公共壳、根令牌、基础组件与状态色',
    multiFrameworkPolicy: '绑定 1 套主框架 + 模块登记增补项',
    gatePolicy: '底线强制门禁：框架已覆盖部分强制校验，新增业务块核对增补说明后放行',
    summary: '适用于绝大多数常规业务模块，在守住系统统一底线的同时，不阻塞业务特有的专业视图演进。',
    bullets: [
      '框架已规定的导航、双主题令牌、可读性底线与通用异常状态不允许被篡改或重定义',
      '框架未覆盖的业务专属视图（如时序泳道、代码差异块）允许增补，须写明用途与边界',
      '沉淀成熟的模块增补项可在版本评审后一键提炼升级进公共框架',
    ],
  },
  {
    id: 'loose',
    name: '宽松',
    tagline: '引导与规劝 · 支持多框架并行与局部重构',
    badgeTone: 'loose',
    uncoveredPolicy: '自由设计新形态与新交互，无需前置审批',
    overridePolicy: '允许根据场景调整部分框架细节，允许局部或整页重构',
    multiFrameworkPolicy: '允许多个框架并行绑定（主框架 + 扩展画布/跨端框架）',
    gatePolicy: '规劝级门禁：框架偏离仅生成引导建议不阻断交付，仅保留安全隐私与可运行底线',
    summary: '适用于创新孵化工作台、作品展示、跨端新体验探索及老模块重构期，框架扮演高审美顾问而非枷锁。',
    bullets: [
      '在框架大方向内自由探索布局、密度与微交互细节，支持对局部模块做彻底重构',
      '支持同一模块或稿件并行绑定多套框架（例如同时引用控制台主框架与自由画布扩展框架）',
      '框架检查转为可读的设计规劝提示，帮助设计者知晓偏离点而不限制创造力',
    ],
  },
];

export interface PrincipleItem {
  no: string;
  title: string;
  body: string;
  ref: string;
}

export interface FlowStepItem {
  step: string;
  title: string;
  sub: string;
  active?: boolean;
}

export interface ArchColumnItem {
  zone: string;
  badge: string;
  items: string[];
  muted?: boolean;
}

export interface RuleAdjustmentRow {
  before: string;
  after: string;
}

export interface TermMappingRow {
  systemTerm: string;
  uiTerm: string;
  note: string;
}

export interface BaselineSpecRow {
  label: string;
  spec: string;
}

export interface ColorSwatchSpec {
  name: string;
  cssVar: string;
  lightHex: string;
  darkHex: string;
  use: string;
  contrast: string;
  softLightHex?: string;
  softDarkHex?: string;
}

export interface StatusColorMappingRow {
  label: string;
  tone: 'info' | 'active' | 'ok' | 'danger-soft' | 'danger-solid' | 'warn' | 'muted';
  tokenName: string;
  meaning: string;
  rule: string;
}

export interface TypeScaleRow {
  role: string;
  sizeWeight: string;
  lineHeight: string;
  sample: string;
  mono?: boolean;
  isTag?: boolean;
  px: number;
  weight: number;
}

export interface CodeMapRow {
  pattern: string;
  component: string;
  rule: string;
}

export interface FrameworkRichProfile {
  id: string;
  subtitle: string;
  targetEnv: string;
  summary: string;
  defaultTier: GovernanceTierId;
  pillarsReady: [boolean, boolean, boolean, boolean];
  principles: PrincipleItem[];
  flowTitle: string;
  flowSteps: FlowStepItem[];
  archZones: ArchColumnItem[];
  archFootnote: string;
  adjustmentsTitle: string;
  adjustments: RuleAdjustmentRow[];
  terms: TermMappingRow[];
  readability: BaselineSpecRow[];
  reminders: Array<{ place: string; content: string; rule: string }>;
  conventions: BaselineSpecRow[];
  palettes: {
    primary: ColorSwatchSpec[];
    neutral: ColorSwatchSpec[];
    semantic: ColorSwatchSpec[];
    dedicated: ColorSwatchSpec[];
  };
  statusMappings: StatusColorMappingRow[];
  statusNote: string;
  brandNote: string;
  typeScale: TypeScaleRow[];
  spacingScale: number[];
  spacingRule: string;
  radii: Array<{ px: string; target: string; radius: number }>;
  elevations: Array<{ name: string; spec: string; kind: 'flat' | 'sunken' | 'sheet' | 'modal' }>;
  codeMappings: CodeMapRow[];
}

export const FRAMEWORK_PROFILES: Record<string, FrameworkRichProfile> = {
  'FW-CDS-UI': {
    id: 'FW-CDS-UI',
    subtitle: '对齐桌面控制台与移动抽屉双端体验 · 1440×900 / 375×812 · 85% 标准全局尺度 · 深浅双主题同源令牌',
    targetEnv: 'Web 控制台 + 移动响应式',
    summary:
      '面向研发交付、工程规划、设计协同与运行监控的高密度生产力界面标准。所有色彩、字阶、圆角与阴影统一收口至根主题变量（index.css），任何一屏都能在 2 秒内回答「当前状态是什么、下一步该点哪个主动作」，彻底消除硬编码色值、套娃边框与多处数字口径冲突。',
    defaultTier: 'standard',
    pillarsReady: [true, true, true, true],
    principles: [
      {
        no: '01',
        title: '打开就知道要做什么',
        body: '工作区按「待我处理 → 最新变化 → 进行中 → 参考资料」排序；只展示当前角色有权限推进的动作，点击计数直达目标项。',
        ref: '见 R-01 / A-01',
      },
      {
        no: '02',
        title: '每屏只有一个主按钮',
        body: '实心主色按钮（Primary）永远只留给当前流程最核心的推进动作；其余辅助动作降为描边次按钮、幽灵按钮或收进更多菜单。',
        ref: '见 R-02 / A-02',
      },
      {
        no: '03',
        title: '「下一步」说人话',
        body: '详情顶部的下一步行动卡直接回答「这一步该做什么、为什么」，且卡片标题与主操作按钮严格同名，不暴露底层状态机代号。',
        ref: '见 R-04 / A-04',
      },
      {
        no: '04',
        title: '先问场景，再给字段',
        body: '2 至 5 个业务分支优先采用写明后果的选项卡片（OptionCards）替代干瘪下拉框，用现场可对上号的人话代替系统枚举。',
        ref: '见 R-04 / A-05',
      },
      {
        no: '05',
        title: '只在需要时出现',
        body: '退回理由、例外原因、高级过滤等次级输入仅在触发对应分支时展开；默认界面保持克制，不预铺满屏空表单。',
        ref: '见 R-04 / A-05',
      },
      {
        no: '06',
        title: '不可逆操作讲清后果',
        body: '撤销基线、停用在线账号、淘汰生产实例等破坏性操作必须用红色标明影响范围与受影响对象数，并经显式确认后执行。',
        ref: '见 R-02 / A-06',
      },
      {
        no: '07',
        title: '每次提交都有回执',
        body: '写操作完成后明确告知保存了什么、影响了哪处、下一步交接给谁；超时或结果不确定时沿用原请求核对，绝不前端假定成功。',
        ref: '见 R-11 / A-06',
      },
      {
        no: '08',
        title: '看得见实时进度',
        body: '构建、验收取证与模型生成须展示阶段进度、比例分布条或流式日志；静止「加载中」超过 2 秒视为体验缺陷。',
        ref: '见 R-03 / A-03',
      },
    ],
    flowTitle: '主流程（设计框架绑定与交付闭环）',
    flowSteps: [
      { step: '立项接入', title: '关联模块与需求条款' },
      { step: '约束定级', title: '选定严格 / 标准 / 宽松' },
      { step: '正式壳出稿', title: '复用令牌与组件标本' },
      { step: '门禁自检', title: '双主题四视口与状态走查' },
      { step: '实现与取证', title: '按交接清单逐项对齐' },
      { step: '签收与沉淀', title: '增补项回流升级框架', active: true },
    ],
    archZones: [
      {
        zone: '主导航轨 AppRail',
        badge: '全局固定 · 56px',
        items: ['按权限渲染一级模块入口', '底部固定主题切换与个人账号', '禁止塞入模块内部页签或局部筛选', '手机端自动收进顶栏抽屉菜单'],
      },
      {
        zone: '位置顶栏 TopBar',
        badge: '单行 · 44px',
        items: ['面包屑仅表达位置（到上一级为止）', '项目切换器内嵌于面包屑项目段', '右侧仅放实例切换与全局通知铃铛', '页头切换页签时位置零跳动'],
      },
      {
        zone: '模块工作区 Workspace',
        badge: '三层表面 · 独立滚动',
        items: ['角色页签（交付 / 验收 / 记录）按职责分区', '主内容与右侧辅助轨 1px 发丝线分隔', '列表支持卡片墙与高密度表格切换', '同屏最多保留 1 条分级提示条'],
      },
      {
        zone: '移动抽屉与动作底栏',
        badge: '375px 窄屏契约',
        items: ['详情顶栏收敛为「返回上一级」', '多列面板按主次转为单列自然纵向流', '底部主动作栏预留安全区且不遮挡输入', '宽表在所属容器内横滑，整页零溢出'],
        muted: true,
      },
    ],
    archFootnote: '架构铁律：内部交付台账、迁移记录与调试探针严禁做成常驻产品导航入口；所有模块视图切换统一放在工作区顶栏受控槽位。',
    adjustmentsTitle: '对历史散乱界面规则的 8 项统一收敛',
    adjustments: [
      { before: '1 框架只存几块颜色和纯文本 Markdown，缺少交互与状态契约', after: '框架强制包含「原则架构、视觉规范、活体组件、通用状态」四大支柱' },
      { before: '2 所有稿件一刀切死卡同一套规则，创新页被卡死、标准页却越界', after: '框架外设「严格 / 标准 / 宽松」三级约束类别，门禁与自由度按级匹配' },
      { before: '3 页面五层圆角灰框套娃，信息面积被框线吃掉', after: '采用三层表面（底色 / 抬升 / 凹陷）与 1px 发丝线，剥除冗余外框' },
      { before: '4 亮色模式混入硬编码深色底块（#0a0a0f 等），切换刺眼', after: '全量引用双主题语义令牌，亮色为暖白纸感表面，零深色硬编码残留' },
      { before: '5 页头与卡片出现多个实心高亮徽标，抢夺主操作按钮视线', after: '次要计数退为低饱和中性胶囊，每屏仅保留 1 个实心主色行动按钮' },
      { before: '6 界面直接裸露 needs_evidence、409、branchId 等英文内部词', after: '由统一用语对照表与状态映射表驱动，界面只说用户可理解的中文' },
      { before: '7 同一待办在顶栏、页签、列表角标重复刷红点，且读后不消', after: '同一件事只提醒一次；仅需动手项显示数字角标，已读立即消退' },
      { before: '8 超时或断网时前端直接报错或清空表单，易引发重复提交', after: '统一采用「提交结果不确定」契约：锁重提、保输入、沿用原请求核对' },
    ],
    terms: [
      { systemTerm: 'needs_evidence', uiTerm: '待补证据', note: '程序取证尚缺对应视口或主题实拍，琥珀色提示而非绿色通过' },
      { systemTerm: 'freeze / unfreeze', uiTerm: '定为实施基线 / 撤销定稿', note: '明确表达该版本是否作为开发实现的锁定契约' },
      { systemTerm: '409 Conflict / revision mismatch', uiTerm: '内容已被他人更新', note: '引导用户点击「刷新并重新核对」，禁止展示 HTTP 状态码' },
      { systemTerm: 'idempotency / requestId pending', uiTerm: '暂未确认是否提交成功', note: '超时或断连时禁止再次点击提交，刷新核对服务端真实回执' },
      { systemTerm: 'framework proposal (strict overflow)', uiTerm: '补充框架提议', note: '严格模式下遇到框架缺口时的唯一合法扩充通道' },
      { systemTerm: 'worktree / ephemeral container', uiTerm: '分支预览环境', note: '面向产品与测试验收时统一称分支预览，技术细节收进诊断面板' },
    ],
    readability: [
      { label: '字号底线', spec: '正文 13.5px–14px，字段 13px，辅助与标签 >= 12px；全站严禁小于 12px 的承载文字' },
      { label: '全局界面尺度', spec: '兼容 80% 紧凑 / 85% 标准（默认） / 100% 宽松三档切换，按钮不折行、卡片自适应增高' },
      { label: '双主题对比度', spec: '正文与背景 >= 7:1，辅助文字与语义标签在深浅双主题下实测对比度均 >= 4.5:1' },
      { label: '数字与度量', spec: '统计值、版本号、耗时统一启用 tabular-nums 等宽数字与千分位，单位紧跟数字不换行' },
      { label: '时间格式', spec: '当年显示 MM/DD HH:mm（如 12/13 00:16），跨年补年份，常规列表不显示秒数' },
      { label: '标识与脱敏码值', spec: '提交哈希、令牌前缀（key_demo****）统一使用 JetBrains Mono 等宽字体且强制脱敏' },
      { label: '点击与间距热区', spec: '桌面控件高 >= 32px，移动触控区 >= 40×40px；破坏性按钮与常规主按钮间距 >= 10px' },
      { label: '多维状态编码', spec: '状态同时采用「几何形状 + 语义色 + 中文词」三重编码，色觉障碍用户亦可无损分辨' },
    ],
    reminders: [
      { place: '主导航 / 全局铃铛', content: '跨项目授权审批、分配给本人的控制权交接', rule: '全站唯一红/橙数字角标；处理或接手后即时归零' },
      { place: '稿件角色页签', content: '该角色名下待动手的事项数（如验收未通过项数）', rule: '仅需动手时显示数字；纯历史记录总量绝不挂角标' },
      { place: '设计库卡片左上角', content: '上次访问后出现的新稿或新版本（如「新 V4」）', rule: '打开浏览后自动消退，不挂无法消掉的永久标签' },
      { place: '列表与分区标题旁', content: '分类汇总计数（如「15 条反馈」「3 套框架」）', rule: '中性灰底胶囊，仅表达规模信息，不算待办提醒' },
    ],
    conventions: [
      { label: '筛选与搜索', spec: '高频状态用单行分段胶囊（<= 5 项），多条件收进筛选弹层；已选条件显式展示并支持一键重置' },
      { label: '列表与滚动', spec: '桌面双栏各自独立滚动、顶底对齐；空态区分「尚未产生数据」与「筛选条件无匹配」' },
      { label: '选项卡片替代下拉', spec: '2–5 个带业务策略含义的选项（如严格/标准/宽松）一律平铺为选项卡片，直接写明规则后果' },
      { label: '弹窗与抽屉', spec: '复杂查看用右侧抽屉，阻断决策用居中模态框；标题与底栏固定，内容区独立滚动' },
      { label: '键盘与焦点可达', spec: '所有交互控件具备清晰 :focus-visible 描边，打开弹层自动聚焦并在关闭后归还触发点焦点' },
      { label: '未保存离开拦截', spec: '编辑表单或放置评论有未提交内容时，切换路由或关闭抽屉须提示「继续编辑 / 放弃修改」' },
      { label: '轻提示与错误分级', spec: '成功回执用 2 秒自动消失轻提示；需要用户决策或知晓未保存范围的错误用单按钮确认框' },
    ],
    palettes: {
      primary: [
        { name: '主色 炽橙', cssVar: '--primary', lightHex: '#F26B0D', darkHex: '#FF7A33', use: '唯一主操作按钮、当前页签下划线、选中外圈', contrast: '深色墨字 7.4:1' },
        { name: '主色 悬停按下', cssVar: '--primary-hover', lightHex: '#E06008', darkHex: '#FF661A', use: '主按钮悬停与按下反馈态', contrast: '实测 >= 6.8:1' },
        { name: '主色 浅底', cssVar: '--primary-soft', lightHex: '#FDF0E6', darkHex: '#301A0C', use: '当前步骤高亮底、选中卡片微染色背景', contrast: '配主色字 >= 5.2:1' },
        { name: '主色 文字墨色', cssVar: '--primary-ink', lightHex: '#B34D0E', darkHex: '#FF8547', use: '浅底上的强调文字与可点击链接（亮色专压深两档）', contrast: '双主题 >= 5.1:1' },
      ],
      neutral: [
        { name: '工作区底色', cssVar: '--surface-base', lightHex: '#F9F5F0', darkHex: '#0D0F12', use: '页面与主工作区底层背景（亮色暖纸感，暗色深岩蓝）', contrast: '基准背景层' },
        { name: '抬升卡片层', cssVar: '--surface-raised', lightHex: '#FFFFFF', darkHex: '#1D2026', use: '卡片、抽屉、弹窗与激活分段滑块', contrast: '较底色提亮 Δ7%' },
        { name: '凹陷内嵌层', cssVar: '--surface-sunken', lightHex: '#EFE9E1', darkHex: '#090A0D', use: '搜索框槽、分段器底座、代码与日志内嵌面板', contrast: '较底色下沉一档' },
        { name: '发丝分隔线', cssVar: '--hairline', lightHex: '#DDD6CE', darkHex: '#292D36', use: '面板分栏线、卡片 1px 描边、表格行分隔', contrast: '克制不抢正文' },
        { name: '控件强描边', cssVar: '--hairline-strong', lightHex: '#BEB5AA', darkHex: '#3D424F', use: '输入框悬停、次级按钮边框、激活态轮廓', contrast: '边界清晰可辨' },
        { name: '文字 一级正文', cssVar: '--foreground', lightHex: '#2E241F', darkHex: '#E4E4E8', use: '页面标题、卡片主标题、正文与核心数值', contrast: '12.6:1 / 13.4:1' },
        { name: '文字 二级说明', cssVar: '--dw-muted', lightHex: '#5C5049', darkHex: '#A6A6B0', use: '字段标签、列表摘要、发布时间与次要说明', contrast: '6.8:1 / 6.1:1' },
        { name: '文字 占位提示', cssVar: '--muted-foreground', lightHex: '#70635C', darkHex: '#94949E', use: '输入框 Placeholder 与空态辅助图标', contrast: '4.9:1 / 5.1:1' },
      ],
      semantic: [
        { name: '正常 / 已签收', cssVar: '--ok / --ok-ink', lightHex: '#059669', darkHex: '#34D399', softLightHex: '#ECFDF5', softDarkHex: '#0F241D', use: '验收通过、已采用、构建健康状态', contrast: '配浅底 >= 5.4:1' },
        { name: '提醒 / 待确认', cssVar: '--warn / --warn-ink', lightHex: '#D97706', darkHex: '#FBBF24', softLightHex: '#FFFBEB', softDarkHex: '#261C09', use: '待补证据、待复核、模块标准增补提示', contrast: '配浅底 >= 5.1:1' },
        { name: '危险 / 未通过', cssVar: '--bad / --destructive', lightHex: '#DC2626', darkHex: '#F87171', softLightHex: '#FEF2F2', softDarkHex: '#2B1111', use: '门禁驳回、超期阻断、不可逆破坏操作', contrast: '配浅底 >= 5.3:1' },
        { name: '信息 / 进行中', cssVar: '--info / --dw-info-ink', lightHex: '#0284C7', darkHex: '#7DD3FC', softLightHex: '#F0F9FF', softDarkHex: '#0E202B', use: '实施中、交接流转、系统级中性提示条', contrast: '配浅底 >= 5.2:1' },
      ],
      dedicated: [
        { name: '序列 1 琥珀橙', cssVar: '--series-1', lightHex: '#EA580C', darkHex: '#EA580C', use: '多维图表第 1 序列（与状态四色严格隔离）', contrast: '色盲安全 ΔE 20.5' },
        { name: '序列 2 深海青', cssVar: '--series-2', lightHex: '#0284C7', darkHex: '#0284C7', use: '多维图表第 2 序列', contrast: '对底对比 >= 3.4:1' },
        { name: '序列 3 青柠绿', cssVar: '--series-3', lightHex: '#65A30D', darkHex: '#65A30D', use: '多维图表第 3 序列', contrast: '对底对比 >= 3.2:1' },
        { name: '序列 4 鸢尾紫', cssVar: '--series-4', lightHex: '#8B5CF6', darkHex: '#8B5CF6', use: '多维图表第 4 序列 / 宽松并行扩展标识', contrast: '常视 ΔE 24.4' },
      ],
    },
    statusMappings: [
      { label: '待接手', tone: 'muted', tokenName: '--surface-sunken + --dw-muted', meaning: '已提出需求或反馈，尚未开始处理', rule: '空心圆符号 ○；不抢进行中注意力' },
      { label: '正在实施', tone: 'info', tokenName: '--info / 14% 浅底', meaning: '接手方已点「收到，开始做」，处于活跃推进期', rule: '与页头控制权计时条联动同步' },
      { label: '待确认 / 待补证据', tone: 'warn', tokenName: '--warn / 15% 浅底 + --warn-ink', meaning: '已提交结果等待复核，或尚缺某视口实拍证据', rule: '半实心圆 ◐；严禁误用绿色通过色' },
      { label: '已采用 / 已签收', tone: 'ok', tokenName: '--ok / 14% 浅底 + --ok-ink', meaning: '全部门禁与实拍证据核对通过，正式结案', rule: '实心绿圆 ●；终态，历史差异归档留证' },
      { label: '验收未通过', tone: 'danger-soft', tokenName: '--destructive / 12% 浅底', meaning: '存在失败检查项或被评审退回，需修改后重验', rule: '旋转菱形 ◆；点击直达失败根因首行' },
      { label: '阻断异常', tone: 'danger-solid', tokenName: '--destructive 实底', meaning: '构建崩溃、鉴权失效或越界被严格门禁拦截', rule: '全系统唯一实底红签，仅用于最高优阻断' },
      { label: '已归档 / 已停用', tone: 'muted', tokenName: '--surface-sunken + --hairline', meaning: '历史版本或已关闭事项，仅供回溯查阅', rule: '附关闭时间与原因，不再计入待办' },
    ],
    statusNote: '双维度正交原则：「生命周期状态」（待接手 / 实施中 / 已签收 / 未通过）与「框架约束类别」（严格 / 标准 / 宽松）分属两套独立映射表，并列展示、互不覆盖。',
    brandNote: '左上角统一采用 CDS 棱晶几何标（CdsGem）+ 系统面包屑；模块与框架名称直写业务真名（如「CDS 公共界面框架」），不拼接冗余环境后缀。',
    typeScale: [
      { role: '页面主标题', sizeWeight: '20px / 650', lineHeight: '行高 26 · 字距 -0.02em', sample: '设计框架与约束治理', px: 20, weight: 650 },
      { role: '核心主指标', sizeWeight: '26px / 700', lineHeight: '行高 32 · 等宽数字', sample: '12,480 次核验', mono: true, px: 26, weight: 700 },
      { role: '次级统计数字', sizeWeight: '18px / 650', lineHeight: '行高 24 · 等宽数字', sample: '99.4% 通过', mono: true, px: 18, weight: 650 },
      { role: '区块与卡片标题', sizeWeight: '15px / 650', lineHeight: '行高 22', sample: '三级约束类别策略矩阵', px: 15, weight: 650 },
      { role: '正文与长说明', sizeWeight: '13.5px / 400', lineHeight: '行高 21', sample: '所有色彩、字阶与圆角统一收口为根主题令牌。', px: 13.5, weight: 400 },
      { role: '表格与键值字段', sizeWeight: '13px / 500', lineHeight: '行高 20', sample: '绑定框架：FW-CDS-UI v3（标准约束）', px: 13, weight: 500 },
      { role: '辅助信息与时间戳', sizeWeight: '12px / 450', lineHeight: '行高 18', sample: '最近核验 12/13 00:16 · commit 20fd404f', mono: true, px: 12, weight: 450 },
      { role: '状态与分类标签', sizeWeight: '12px / 600', lineHeight: '高 20px · 圆角 4px', sample: '正在实施', isTag: true, px: 12, weight: 600 },
    ],
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '工作区外边距 16–24px · 卡片内边距 12–16px · 同组卡片间距 12px · 字段行间距 8px · 触控热区 >= 40×40px',
    radii: [
      { px: '4px', target: '状态标签 · 代码块', radius: 4 },
      { px: '7px', target: '按钮 · 输入框 · 分段项', radius: 7 },
      { px: '10px', target: '业务卡片 · 标本面板', radius: 10 },
      { px: '12px', target: '模态弹窗 · 浮层抽屉', radius: 12 },
    ],
    elevations: [
      { name: '常规卡片：零糊影', spec: '1px 发丝描边 --hairline + 抬升表面', kind: 'flat' },
      { name: '内嵌槽区：凹陷层', spec: '--surface-sunken + 内边缘细线', kind: 'sunken' },
      { name: '侧边抽屉：定向侧影', spec: '-12px 0 32px 14% 接触影', kind: 'sheet' },
      { name: '模态弹窗：五层体积影', spec: '--shadow-card 顶高光 + 远近氛围影', kind: 'modal' },
    ],
    codeMappings: [
      { pattern: '页面壳体与导航', component: 'ConsoleLayout + AppShell + TopBar', rule: '门禁 G-10 强制校验 .cds-main 正式壳体挂载' },
      { pattern: '按钮（主/次/危险）', component: '.ep-button / .ep-button--primary', rule: '每屏最多 1 个 --primary；图标统一 14px Lucide' },
      { pattern: '状态与约束标签', component: '.dw-status / .fw2-tier-badge', rule: '单一映射表输出文案与 data-tone，禁手写内联色值' },
      { pattern: '策略单选卡片', component: 'OptionCards (.fw2-opt-card)', rule: '2–5 项带后果说明的选择替代原生 select' },
      { pattern: '分段视图切换', component: '.dw-segments / .fw2-seg', rule: '凹陷底座 --surface-sunken + 抬升激活块 --shadow-chip' },
      { pattern: '模态框与侧抽屉', component: 'Radix Dialog + .dw-modal / .dw-fw-drawer', rule: '开启时自动让出诊断浮标，具备焦点环与 Esc 关闭' },
    ],
  },

  'FW-FIELD-MOBILE': {
    id: 'FW-FIELD-MOBILE',
    subtitle: '参照「标识助手 · 移动端规范」提炼 · 390×844 / 375×812 单手现场作业标准 · 户外高对比与适老增强',
    targetEnv: '移动端 H5 / 小程序现场作业',
    summary:
      '面向仓储、验收、巡检等单手握持、高频扫码与户外强光环境的一线作业框架。只承载手机端必须立即完成的核心动作（扫码抽检、差异判定、拍照留证），字号与触控热区整体上调一档，任何页面不出现内部术语与多层嵌套跳转。',
    defaultTier: 'strict',
    pillarsReady: [true, true, true, true],
    principles: [
      { no: '01', title: '打开就知道要验哪一单', body: '首页汇总有权限的「待处理」真实计数，清零时明确显示「都完成了」，零无效入口。', ref: '见 M-01' },
      { no: '02', title: '大拇指区唯一主动作', body: '底部固定 48px 高主动作栏，按钮文案与顶部「下一步卡」完全同名。', ref: '见 M-02' },
      { no: '03', title: '用现场问句代替系统词', body: '用「只会扫外码 / 会拆坏，抽完不能再用」替代「仅外码 / 破坏性作废码」。', ref: '见 M-03' },
      { no: '04', title: '户外强光高对比度', body: '三级辅助文字压深至 #444C57，对比度 >= 5.2:1，支持 elder 适老大字号档。', ref: '见 M-04' },
      { no: '05', title: '差异原因按需出现', body: '仅在实收与应收数量不一致时展开差异原因与现场照片上传，默认零打扰。', ref: '见 M-05' },
      { no: '06', title: '破坏性动作标红写后果', body: '拒绝验收、作废余码等不可逆选项用红色卡片写明作废范围并勾选确认。', ref: '见 M-06' },
      { no: '07', title: '提交回执带剩余进度', body: '提交成功后轻提示 2 秒告知「已验收 · 还剩 N 单」，并给出下一单直达入口。', ref: '见 M-07' },
      { no: '08', title: '扫码多通道即时反馈', body: '合格、不合格、重扫同时用颜色、文字、提示音与震动反馈，数秒内可撤销误扫。', ref: '见 M-08' },
    ],
    flowTitle: '主流程（现场包材扫码验收闭环）',
    flowSteps: [
      { step: '工作台', title: '待处理计数直达' },
      { step: '待验收列表', title: '卡片标出所处环节' },
      { step: '验收单详情', title: '下一步卡引导扫码' },
      { step: '扫码抽检', title: '实时显示还差几件' },
      { step: '作出决定', title: '确认 / 调减 / 拒绝' },
      { step: '提交回执', title: '自动衔接下一张', active: true },
    ],
    archZones: [
      { zone: '工作台 Tab 1', badge: '统一入口', items: ['问候与当前企业身份', '顶部待处理按类型汇总', '底部拇指区快捷「扫码验收」', '不超过 7 个常用功能平铺'] },
      { zone: '待办 Tab 2', badge: '唯一红点角标', items: ['待办 / 已办双页签切换', '全应用唯一数字角标所在处', '办完自动移入已办回溯'] },
      { zone: '我的 Tab 3', badge: '合并不跳转', items: ['身份与企业一键切换', '扫码提示音与震动开关', '适老大字号模式开关'] },
      { zone: '通知中心', badge: '非底部打扰', items: ['由工作台右上角铃铛进入', '仅放结果知会，不抢待办焦点'], muted: true },
    ],
    archFootnote: '所有模块、快捷动作与底部按钮均由服务端返回的权限与 actions 集合驱动，前端不写死角色分支。',
    adjustmentsTitle: '对现场作业 6 项历史规则的重构收敛',
    adjustments: [
      { before: '1 底部放 4–5 个平级 Tab，消息红点到处闪烁干扰作业', after: '底部仅保留「工作台 / 待办 / 我的」，全应用只在「待办」放唯一数字角标' },
      { before: '2 详情页无历史轨迹、不知下一步该干嘛', after: '顶部置入橙色标记「下一步卡」，底部主按钮与之同名呼应' },
      { before: '3 抽检方式用原生下拉框选系统术语，工人易选错', after: '改为平铺单选卡片，写明「抽完还能不能用」的现场后果' },
      { before: '4 确认、调减、拒绝全部塞进狭小底部弹窗', after: '主决策改为独立全屏确认页，仅轻量差异说明使用底部抽屉' },
      { before: '5 户外阳光下浅灰辅助字看不清', after: '正文 >= 15px、适老档 17px，辅助字压深至 #444C57（对比度 > 5.2:1）' },
      { before: '6 弱网车间提交超时后工人反复连点导致重单', after: '超时统一进入「提交结果不确定」锁定态，一键刷新核对服务端回执' },
    ],
    terms: [
      { systemTerm: 'outer_code_only', uiTerm: '只扫外码', note: '扫包装外侧条码，1 个码算 1 件' },
      { systemTerm: 'paired_sampling', uiTerm: '外码 + 内码配对', note: '先扫外箱码，再扫内件对应码，1 组算 1 件' },
      { systemTerm: 'destructive_void_code', uiTerm: '会拆坏，抽完不能再用', note: '抽检过的码自动作废不可恢复，选中时卡片高亮红色警示' },
      { systemTerm: 'batch_final_delivery', uiTerm: '不会了，已全部送完', note: '确认后本订单剩余未回传码自动作废' },
    ],
    readability: [
      { label: '字号与适老档', spec: '常规正文 >= 15px，适老档正文 17px、主数字 28px、主按钮 19px；绝不用 12px 以下字号' },
      { label: '微信字体放大', spec: '系统字体放大至 1.3 倍时不截断、不重叠，卡片高度自适应延展' },
      { label: '触控点击区域', spec: '所有可点控件 >= 44×44px（适老档按钮高 52–56px），破坏性按钮间距 >= 12px' },
      { label: '脱敏码值核对', spec: '条码采用等宽字体分段脱敏（8812****3341），便于现场肉眼逐位核对尾号' },
    ],
    reminders: [
      { place: '底部「待办」Tab', content: '所有需本人处理的验收与差异单', rule: '全应用唯一数字角标' },
      { place: '页签括号计数', content: '待验收 (9)、验收中 (3)', rule: '中性灰字仅表规模，不算提醒' },
    ],
    conventions: [
      { label: '数字步进输入', spec: '高 48px 步进器支持点击增减与中间直输数字键盘，超上限时加号置灰并就近提示' },
      { label: '软键盘防遮挡', spec: '输入框获焦时底部动作栏自动顶到键盘上方，正在输入的字段不被遮挡' },
      { label: '现场照片上传', spec: '选填项显式注明「选填」；上传中显示进度，单张失败支持独立重传而不丢表单' },
    ],
    palettes: {
      primary: [
        { name: '主色 深海蓝', cssVar: '--fw-navy', lightHex: '#1D4A74', darkHex: '#4B89C2', use: '主动作按钮、核心数字、选中态边框', contrast: '白字 8.9:1' },
        { name: '点缀 现场橙', cssVar: '--fw-accent', lightHex: '#C97729', darkHex: '#F09A48', use: '下一步行动标记、当前页签指示条', contrast: '>= 4.8:1' },
      ],
      neutral: [
        { name: '页面浅灰底', cssVar: '--surface-base', lightHex: '#F4F6F9', darkHex: '#0E131A', use: '列表与详情底色', contrast: '基准层' },
        { name: '纯白卡片', cssVar: '--surface-raised', lightHex: '#FFFFFF', darkHex: '#18202C', use: '1px 描边无阴影业务卡片', contrast: '清晰分层' },
      ],
      semantic: [
        { name: '合格 / 已验收', cssVar: '--ok', lightHex: '#2E7D47', darkHex: '#4ADE80', softLightHex: '#EAF4EE', softDarkHex: '#102819', use: '验收确认通过、抽检合格', contrast: '>= 5.5:1' },
        { name: '危险 / 拒绝作废', cssVar: '--bad', lightHex: '#C2413A', darkHex: '#F87171', softLightHex: '#FBECEA', softDarkHex: '#2C1212', use: '拒绝验收、作废余码警示', contrast: '>= 5.3:1' },
      ],
      dedicated: [
        { name: '扫码暗室底', cssVar: '--scan-dark', lightHex: '#121A24', darkHex: '#070B10', use: '摄像头扫码页专用高反差深底', contrast: '白字 15.2:1' },
      ],
    },
    statusMappings: [
      { label: '待验收', tone: 'info', tokenName: '深海蓝描边浅底', meaning: '包材已回传，尚未开始抽检', rule: '列表与详情右上角固定位置' },
      { label: '验收中', tone: 'active', tokenName: '深海蓝线框', meaning: '已开始扫码抽检、尚未作出最终决定', rule: '卡片副文同步写出「还差 N 件」' },
      { label: '已验收', tone: 'ok', tokenName: '成功绿浅底', meaning: '已确认或调减实收完成验收', rule: '终态，后续差异单不覆盖此结论' },
      { label: '验收异常', tone: 'danger-solid', tokenName: '危险红实底', meaning: '服务端核验异常，需平台支持介入', rule: '全场唯一实底红标签' },
    ],
    statusNote: '验收结论（待验收/已验收/未通过）与差异处理（差异待处理/已处理）分属两个正交维度，由同一份状态映射表输出。',
    brandNote: '深色底座白色圆角菱形品牌标，统一命名「标识助手」，不叠加冗余客户端后缀。',
    typeScale: [
      { role: '页面主数字', sizeWeight: '28px / 600', lineHeight: '行高 34 · 等宽数字', sample: '12,000 张', mono: true, px: 28, weight: 600 },
      { role: '导航与区块标题', sizeWeight: '17px / 600', lineHeight: '行高 24', sample: '验收单详情 · 抽检结果', px: 17, weight: 600 },
      { role: '正文说明', sizeWeight: '15px / 400', lineHeight: '行高 22', sample: '请核对实物到货数量与外箱条码', px: 15, weight: 400 },
      { role: '状态标签', sizeWeight: '12px / 500', lineHeight: '高 22px', sample: '待验收', isTag: true, px: 12, weight: 500 },
    ],
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '页面左右 16px · 卡片内距 16px · 卡片间距 12px · 点击热区 >= 44×44px',
    radii: [
      { px: '4px', target: '状态标签', radius: 4 },
      { px: '6px', target: '输入框 · 选项', radius: 6 },
      { px: '10px', target: '业务卡片', radius: 10 },
      { px: '14px', target: '底部弹窗', radius: 14 },
    ],
    elevations: [
      { name: '业务卡片：无阴影', spec: '1px 描边 #E4E8EE', kind: 'flat' },
      { name: '底部抽屉：向上柔影', spec: '0 -8px 28px 14%', kind: 'sheet' },
    ],
    codeMappings: [
      { pattern: '主次按钮', component: 'wd-button (primary / info / error)', rule: '高 44px（底栏 48px），动作不存在时不渲染' },
      { pattern: '单选策略卡', component: 'OptionCards (wd-radio-group)', rule: '2–5 项平铺替代原生 picker' },
    ],
  },

  'FW-DATA-CANVAS': {
    id: 'FW-DATA-CANVAS',
    subtitle: '自由画布、节点拓扑与作品展示舞台扩展规范 · 供「宽松」约束模式下与主框架并行组合',
    targetEnv: '无限画布 / 全屏演示舞台',
    summary:
      '为拓扑编排、涌现白板、全屏作品展示舞台提供的并行扩展框架。定义缩放平移手势、节点连线色盲安全色与沉浸式自动隐退浮层，常在「宽松」约束模式下与 FW-CDS-UI 或 FW-MAP-ADMIN 并行挂载。',
    defaultTier: 'loose',
    pillarsReady: [true, true, true, true],
    principles: [
      { no: '01', title: '画布是唯一主角', body: '工具栏采用四角悬浮胶囊，空闲 2.5 秒自动半透明退隐，不切碎画布视野。', ref: '见 C-01' },
      { no: '02', title: '缩放与键盘一指直达', body: '缩放合一菜单，方向键切稿、空格平移、Esc 退回常规壳体。', ref: '见 C-02' },
      { no: '03', title: '连线语义与状态解耦', body: '调用链与外部依赖采用独立图谱色，不占用红黄绿健康告警色。', ref: '见 C-03' },
      { no: '04', title: '无显卡慢机帧率兜底', body: '静止态零轮询重绘，减少动态模式下关闭弹性粒子过渡。', ref: '见 C-04' },
    ],
    flowTitle: '主流程（多框架并行探索与展示）',
    flowSteps: [
      { step: '进入舞台', title: '继承主框架鉴权与主题' },
      { step: '自由编排', title: '加载画布扩展交互层' },
      { step: '多稿比对', title: '左右方向键瞬时切稿', active: true },
    ],
    archZones: [
      { zone: '沉浸画布层', badge: '100% 视口', items: ['点阵或暗格自适应底纹', '节点与连线虚拟化裁剪'] },
      { zone: '悬浮控制角', badge: '空闲隐退', items: ['左上返回与标题', '右上视口切换与全屏按钮'] },
    ],
    archFootnote: '作为并行辅助框架时，鉴权、主题变量与错误弹窗仍沿用宿主主框架契约。',
    adjustmentsTitle: '画布场景相对常规表单页的规则放宽说明',
    adjustments: [
      { before: '固定 1240px 居中容器限制拓扑展开', after: '允许 100vw × 100dvh 贴边沉浸式舞台布局' },
      { before: '禁用拖拽与自定义快捷键', after: '允许节点拖拽与方向键快捷切稿，保留键盘焦点可达备选' },
    ],
    terms: [
      { systemTerm: 'viewport_fit_bounds', uiTerm: '适应屏幕', note: '一键缩放居中显示全部画布节点' },
    ],
    readability: [
      { label: '缩放可读范围', spec: '100% 基准下节点标题 >= 13px；缩至 50% 以下自动折叠次级属性为语义色块' },
    ],
    reminders: [
      { place: '右上讨论胶囊', content: '针对当前展示稿的评论数', rule: '静态计数，点击展开侧栏' },
    ],
    conventions: [
      { label: '无显卡兼容', spec: '静止状态下 CPU 占用 <= 5%，禁止后台常驻 requestAnimationFrame 空转' },
    ],
    palettes: {
      primary: [
        { name: '画布聚焦紫', cssVar: '--graph-call', lightHex: '#4F46E5', darkHex: '#818CF8', use: '选中节点外圈与主调用连线', contrast: '>= 4.9:1' },
      ],
      neutral: [
        { name: '舞台深邃底', cssVar: '--surface-sunken', lightHex: '#EFE9E1', darkHex: '#090A0D', use: '衬托作品与节点的低干扰底布', contrast: '基准层' },
      ],
      semantic: [
        { name: '节点就绪绿', cssVar: '--ok', lightHex: '#059669', darkHex: '#34D399', softLightHex: '#ECFDF5', softDarkHex: '#0F241D', use: '节点运行健康', contrast: '>= 5.4:1' },
      ],
      dedicated: [
        { name: '外部依赖紫', cssVar: '--graph-external', lightHex: '#7C3AED', darkHex: '#A78BFA', use: '第三方服务节点连线', contrast: '>= 4.6:1' },
      ],
    },
    statusMappings: [
      { label: '探索方向稿', tone: 'warn', tokenName: '--warn / 15% 浅底', meaning: '非正式交付样张，供方向比选', rule: '在作品展示与正式稿严格区分' },
    ],
    statusNote: '画布节点状态色与宿主控制台保持同一语义字典。',
    brandNote: '沿用宿主系统左上角标识，全屏演示时自动收进顶栏悬浮条。',
    typeScale: [
      { role: '舞台标题', sizeWeight: '18px / 650', lineHeight: '行高 24', sample: '涌现画布 · 多框架并行舞台', px: 18, weight: 650 },
    ],
    spacingScale: [4, 8, 12, 16, 24],
    spacingRule: '节点最小间距 24px · 悬浮栏边距 12px',
    radii: [
      { px: '8px', target: '悬浮工具胶囊', radius: 8 },
      { px: '10px', target: '画布节点卡', radius: 10 },
    ],
    elevations: [
      { name: '悬浮工具条', spec: '1px 描边 + 轻接触影', kind: 'sheet' },
    ],
    codeMappings: [
      { pattern: '全屏舞台容器', component: 'PresentStage (.dw-present)', rule: '支持桌面/手机视口一键切换与键盘切稿' },
    ],
  },
};
