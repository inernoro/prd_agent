/* 演示工作区与框架外层三级约束治理（严格 / 标准 / 宽松）及补充提议状态数据
 * 作为 design.json demoData 的标准输入之一（src/fixtures.ts + src/data-design.ts）。 */
import type { DesignEntry, DesignFramework, DesignVersion, DesignWorkspace } from '@shared/design-workspace';
import type { GovernanceTierId } from './data-design';

export const PROJECT_ID = 'star-portal';
export const DEMO_TIME = '2026-12-13T00:16:00.000Z';

export interface ModuleGovernanceBinding {
  id: string;
  targetType: '模块' | '稿件';
  moduleName: string;
  title: string;
  designId?: string;
  versionLabel: string;
  tier: GovernanceTierId;
  primaryFramework: string;
  primaryVersion: number;
  parallelFrameworks: string[];
  supplements: string[];
  refactorScope?: string;
  gateSummary: string;
  updatedAt: string;
  owner: string;
}

export interface FrameworkProposalItem {
  id: string;
  frameworkId: string;
  pillar: '00 原则与架构' | '01 设计规范' | '02 组件规范' | '03 通用状态';
  title: string;
  fromDesign: string;
  fromTier: GovernanceTierId;
  author: string;
  createdAt: string;
  status: 'pending' | 'accepted' | 'merged';
  targetVersion: string;
  summary: string;
}

export const INITIAL_GOVERNANCE_BINDINGS: ModuleGovernanceBinding[] = [
  {
    id: 'bind-account',
    targetType: '稿件',
    moduleName: 'CDS / 账号与登录',
    title: '账号、多身份绑定与高风险改密确认',
    designId: 'DSN-AC303',
    versionLabel: 'V2 · 实施基线',
    tier: 'strict',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过（52/52 项）· 1 项未覆盖冲突态已转提 FWP-018 并合入框架 v3',
    updatedAt: '12/12 18:20',
    owner: '林岚',
  },
  {
    id: 'bind-field',
    targetType: '模块',
    moduleName: '星图 / 现场标识助手',
    title: '包材扫码抽检与差异验收移动端',
    designId: 'DSN-FLD01',
    versionLabel: 'V4 · 已签收',
    tier: 'strict',
    primaryFramework: 'FW-FIELD-MOBILE',
    primaryVersion: 2,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过（38/38 项）· 100% 复用单一状态映射表与 10 种通用状态，零越界',
    updatedAt: '12/12 16:05',
    owner: '周牧',
  },
  {
    id: 'bind-planning',
    targetType: '稿件',
    moduleName: 'CDS / 工程规划',
    title: '工程规划时间线与提案采纳看板',
    designId: 'DSN-19B74',
    versionLabel: 'V2 · 正在实施',
    tier: 'standard',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: [],
    supplements: ['时间线里程碑甘特横条（框架未覆盖，模块专属增补）', '提案影响范围对比折叠卡'],
    gateSummary: '标准门禁通过 · 基础令牌与状态零覆盖，已登记 2 项模块专属增补组件',
    updatedAt: '12/12 21:40',
    owner: '陈默',
  },
  {
    id: 'bind-monitor',
    targetType: '模块',
    moduleName: 'CDS / 运行监控',
    title: '集群服务拓扑、吞吐时序与健康矩阵',
    designId: 'DSN-MON08',
    versionLabel: 'V5 · 实施基线',
    tier: 'standard',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: [],
    supplements: ['顶栏中部 MonitorViewNav 视图切换条', '高密度实例健康蜂窝矩阵'],
    gateSummary: '标准门禁通过 · 保留公共壳与状态四色底线，登记 2 项高密度监控增补',
    updatedAt: '12/11 14:30',
    owner: '苏航',
  },
  {
    id: 'bind-emergence',
    targetType: '稿件',
    moduleName: '星图 / 涌现工作台',
    title: '从碎片材料到作品的自由画布工作台',
    designId: 'DSN-1B2D3',
    versionLabel: 'V14 · 自由探索',
    tier: 'loose',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: ['FW-DATA-CANVAS'],
    supplements: ['双框架并行：主壳沿用 FW-CDS-UI，工作区挂载 FW-DATA-CANVAS 自由节点舞台'],
    refactorScope: '局部重构画布工具栏为四角自动退隐胶囊，放宽单屏居中宽度限制为 100vw',
    gateSummary: '宽松规劝模式 · 2 条布局微调已记录为设计引导说明，隐私与无显卡性能校验通过',
    updatedAt: '12/12 23:10',
    owner: '陆遥',
  },
  {
    id: 'bind-present',
    targetType: '模块',
    moduleName: 'CDS / 设计作品展示',
    title: '多方向样张沉浸式对比与评审舞台',
    designId: 'DSN-PRS02',
    versionLabel: 'V1 · 试用中',
    tier: 'loose',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: ['FW-DATA-CANVAS', 'FW-FIELD-MOBILE'],
    supplements: ['三框架并行预览：同时承载桌面控制台样张、自由画布与 375px 移动端样张'],
    refactorScope: '重构常规表单栅格为全屏舞台 + 键盘方向键瞬时切稿结构',
    gateSummary: '宽松规劝模式 · 框架作为视觉引导不作硬阻断，沙箱安全与双主题可读性通过',
    updatedAt: '12/13 00:05',
    owner: '林岚',
  },
];

export const INITIAL_FRAMEWORK_PROPOSALS: FrameworkProposalItem[] = [
  {
    id: 'FWP-021',
    frameworkId: 'FW-CDS-UI',
    pillar: '02 组件规范',
    title: '补充「三级约束选项卡片（OptionCards）」进入公共表单组件',
    fromDesign: 'DSN-AC303（严格模式）',
    fromTier: 'strict',
    author: '林岚',
    createdAt: '12/12 20:15',
    status: 'pending',
    targetVersion: 'v4 候选',
    summary: '严格模式稿件在配置策略分支时发现原生下拉框无法展示每项的门禁后果，按严格模式「不越界、提议扩充框架」规则申请纳入公共组件库。',
  },
  {
    id: 'FWP-020',
    frameworkId: 'FW-CDS-UI',
    pillar: '03 通用状态',
    title: '新增「提交结果不确定（超时防重提）」标准状态面板',
    fromDesign: 'DSN-FLD01（严格模式）',
    fromTier: 'strict',
    author: '周牧',
    createdAt: '12/11 17:40',
    status: 'accepted',
    targetVersion: 'v4 候选',
    summary: '弱网或网关抖动时禁用原提交按钮并提示刷新核对回执，避免用户连点产生重复单据，已通过架构评审待发版。',
  },
  {
    id: 'FWP-018',
    frameworkId: 'FW-CDS-UI',
    pillar: '03 通用状态',
    title: '统一 409 并发冲突「已被他人更新」弹窗文案与刷新恢复动作',
    fromDesign: 'DSN-AC303（严格模式）',
    fromTier: 'strict',
    author: '陈默',
    createdAt: '12/09 11:20',
    status: 'merged',
    targetVersion: '已合入 v3',
    summary: '消除各页面自行弹出 HTTP 409 错误码的做法，统一收口为单按钮刷新重核弹窗。',
  },
];

function makeDraft(
  id: string,
  designKey: string,
  title: string,
  version: number,
  framework: string,
  frameworkVersion: number,
  systemId: string,
  moduleId: string,
  frozen?: number,
): DesignEntry {
  const ver: DesignVersion = {
    version,
    title,
    sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
    sha256: 'a'.repeat(64),
    prototypeId: `proto-${id.toLowerCase()}`,
    createdAt: '2026-12-12T12:00:00.000Z',
    sourceVerification: 'git',
    publisher: { id: 'u-lin', label: '林岚' },
    note: `${title} · 绑定 ${framework} v${frameworkVersion}`,
    framework,
    frameworkVersion,
    scope: { systemId, moduleId },
    screens: [
      {
        id: 'main',
        name: title,
        route: '#/design?project=' + PROJECT_ID,
        viewport: 'desktop',
        themes: ['light', 'dark'],
        impl: '/design',
      },
    ],
    acceptance: [],
    rationale: '按框架规范构建。',
    spec: {},
    tags: [moduleId],
    decisionIds: [],
    resolves: {},
  };
  return {
    id,
    projectId: PROJECT_ID,
    designKey,
    versions: [ver],
    frozen,
    implementedVersion: frozen,
    scope: { systemId, moduleId },
    comments: [],
    runs: [],
    feedback: [],
  };
}

export function createFrameworkDemoWorkspace(): DesignWorkspace {
  const frameworks: DesignFramework[] = [
    {
      id: 'FW-CDS-UI',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 1,
          title: 'CDS 公共界面框架',
          sourceCommit: '7f0f6e9ff3798985a79e55f64d6ea928b67452df',
          sourceVerification: 'git',
          at: '2026-11-22T10:00:00.000Z',
          by: '林岚',
          note: '首版提取公共壳 AppShell 与双主题基础色板。',
          material: {},
          adoption: { at: '2026-11-22T12:00:00.000Z', by: '林岚' },
        },
        {
          version: 2,
          title: 'CDS 公共界面框架',
          sourceCommit: 'b92a065e8b9abbdf7e5315f16ca1bdd6c4fd0c2f',
          sourceVerification: 'git',
          at: '2026-12-01T10:00:00.000Z',
          by: '林岚',
          note: '补齐 85% 标准尺度、自托管双字体分工与窄屏 375px 可达规则。',
          material: {},
          adoption: { at: '2026-12-01T11:00:00.000Z', by: '林岚' },
        },
        {
          version: 3,
          title: 'CDS 公共界面框架',
          sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
          sourceVerification: 'git',
          at: '2026-12-12T18:00:00.000Z',
          by: '林岚',
          note: '完整升级四大核心支柱（00 交互原则与架构、01 视觉规范与状态映射、02 十宫格活体组件、03 十种通用状态契约），并在外层接入严格/标准/宽松三级约束治理。',
          material: {
            tokens: {
              colors: [
                { name: '主色 炽橙', light: '#F26B0D', dark: '#FF7A33', use: '--primary' },
                { name: '工作区底', light: '#F9F5F0', dark: '#0D0F12', use: '--surface-base' },
                { name: '抬升卡片', light: '#FFFFFF', dark: '#1D2026', use: '--surface-raised' },
                { name: '正常签收', light: '#059669', dark: '#34D399', use: '--ok' },
                { name: '待确认琥珀', light: '#D97706', dark: '#FBBF24', use: '--warn' },
                { name: '异常阻断红', light: '#DC2626', dark: '#F87171', use: '--bad' },
              ],
              typography: [
                { use: '主标题', size: 20, weight: 650 },
                { use: '区块标题', size: 15, weight: 650 },
                { use: '正文', size: 13.5, weight: 400 },
                { use: '标签', size: 12, weight: 600 },
              ],
            },
            rules: '### R-01 公共导航\n### R-02 双主题和表面层级\n### R-03 字体和界面尺度\n### R-04 模块规则\n### R-07 窄屏的可达性\n### R-11 框架版本与对照依据',
            components: '10 类标准组件活标本',
            skeleton: 'ConsoleLayout + AppShell 双端同源壳体',
          },
          charter: {
            status: 'adopted',
            intent: '统一控制台与跨模块协作的交互原则、双主题令牌、活体组件与十态异常契约，并通过外层三级约束兼顾核心一致性与创新自由度。',
            problems: ['消除无原则无状态的简陋色板式框架', '终结一刀切规则导致的越界或卡死'],
            nonGoals: ['不替代具体业务域的数据建模'],
            scope: { system: 'CDS 与星图控制台', modules: ['公共壳', '设计', '工程规划', '账号与登录', '运行监控'] },
            owner: '林岚 · 平台体验架构组',
          },
          adoption: { at: '2026-12-12T19:00:00.000Z', by: '林岚' },
        },
      ],
    },
    {
      id: 'FW-FIELD-MOBILE',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 2,
          title: '现场作业移动端设计框架',
          sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
          sourceVerification: 'git',
          at: '2026-12-11T15:00:00.000Z',
          by: '周牧',
          note: '对标标识助手移动端规范：单手拇指区主动作、现场人话对照表、户外强光高对比度与适老档位。',
          material: {
            tokens: {
              colors: [
                { name: '深海蓝', light: '#1D4A74', dark: '#4B89C2', use: '主动作' },
                { name: '点缀橙', light: '#C97729', dark: '#F09A48', use: '下一步标记' },
                { name: '页面底', light: '#F4F6F9', dark: '#0E131A', use: '背景' },
                { name: '合格绿', light: '#2E7D47', dark: '#4ADE80', use: '通过' },
                { name: '危险红', light: '#C2413A', dark: '#F87171', use: '作废拒绝' },
                { name: '暗室黑', light: '#121A24', dark: '#070B10', use: '扫码底' },
              ],
              typography: [
                { use: '主数字', size: 28, weight: 600 },
                { use: '标题', size: 17, weight: 600 },
                { use: '正文', size: 15, weight: 400 },
              ],
            },
            rules: '### R-01 单手作业架构\n### R-02 户外对比度\n### R-03 适老大字档\n### R-04 服务端动作驱动',
            components: '11 类移动端现场作业组件',
            skeleton: '三页签底栏 + 固定拇指动作栏',
          },
          charter: {
            status: 'adopted',
            intent: '面向一线现场单手握持、扫码抽检与中老年作业人员的高可读移动端规范。',
            problems: ['解决户外看不清与系统术语看不懂'],
            nonGoals: ['不承载复杂多维配置后台'],
            scope: { system: '星图现场端', modules: ['标识助手', '包材验收', '异常处理'] },
            owner: '周牧 · 移动端体验组',
          },
          adoption: { at: '2026-12-11T16:00:00.000Z', by: '周牧' },
        },
      ],
    },
    {
      id: 'FW-DATA-CANVAS',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 1,
          title: '自由画布与演示舞台扩展框架',
          sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
          sourceVerification: 'git',
          at: '2026-12-10T09:30:00.000Z',
          by: '陆遥',
          note: '提供无限画布、节点拓扑色盲安全连线与全屏作品展示舞台，支持在宽松模式下与主框架并行绑定。',
          material: {
            tokens: {
              colors: [
                { name: '聚焦靛紫', light: '#4F46E5', dark: '#818CF8', use: '节点聚焦' },
                { name: '外部依赖紫', light: '#7C3AED', dark: '#A78BFA', use: '外部连线' },
                { name: '舞台底', light: '#EFE9E1', dark: '#090A0D', use: '低干扰底布' },
                { name: '健康绿', light: '#059669', dark: '#34D399', use: '正常节点' },
              ],
              typography: [
                { use: '舞台标题', size: 18, weight: 650 },
                { use: '节点名', size: 13, weight: 600 },
              ],
            },
            rules: '### R-01 沉浸画布主角\n### R-02 空闲浮层隐退\n### R-03 无显卡帧率兜底',
            components: '6 类画布与演示舞台组件',
            skeleton: '100vw 舞台 + 四角悬浮胶囊',
          },
          charter: {
            status: 'adopted',
            intent: '在宽松约束模式下与控制台主框架并行组合，赋能自由白板与全屏作品展示。',
            problems: ['解除常规表单容器对空间画布的束缚'],
            nonGoals: ['不单独定义账号鉴权壳体'],
            scope: { system: '跨系统并行扩展', modules: ['涌现工作台', '作品展示', '服务拓扑'] },
            owner: '陆遥 · 创新交互实验室',
          },
          adoption: { at: '2026-12-10T10:00:00.000Z', by: '陆遥' },
        },
      ],
    },
  ];

  const designs: DesignEntry[] = [
    makeDraft('DSN-AC303', 'cds/account-access', '账号、多身份绑定与高风险改密确认', 2, 'FW-CDS-UI', 3, 'cds', 'account-access', 2),
    makeDraft('DSN-FLD01', 'star/field-helper', '包材扫码抽检与差异验收移动端', 4, 'FW-FIELD-MOBILE', 2, 'star', 'field-helper', 4),
    makeDraft('DSN-19B74', 'cds/planning', '工程规划时间线与提案采纳看板', 2, 'FW-CDS-UI', 3, 'cds', 'engineering-planning', 2),
    makeDraft('DSN-MON08', 'cds/monitoring', '集群服务拓扑、吞吐时序与健康矩阵', 5, 'FW-CDS-UI', 3, 'cds', 'monitoring', 5),
    makeDraft('DSN-1B2D3', 'star/emergence', '从碎片材料到作品的自由画布工作台', 14, 'FW-CDS-UI', 3, 'star', 'emergence', 12),
    makeDraft('DSN-PRS02', 'cds/present', '多方向样张沉浸式对比与评审舞台', 1, 'FW-CDS-UI', 3, 'cds', 'design'),
  ];

  return {
    projectId: PROJECT_ID,
    permissions: {
      actorId: 'u-lin',
      steward: true,
      write: true,
      review: true,
      sign: true,
      frameworkPublish: true,
      implementation: true,
      installedAcceptance: true,
    },
    systems: [
      {
        id: 'cds',
        name: 'CDS 交付平台',
        framework: 'FW-CDS-UI',
        modules: [
          { id: 'design', name: '设计', framework: 'FW-CDS-UI' },
          { id: 'engineering-planning', name: '工程规划', framework: 'FW-CDS-UI' },
          { id: 'account-access', name: '账号与登录', framework: 'FW-CDS-UI' },
          { id: 'monitoring', name: '运行监控', framework: 'FW-CDS-UI' },
        ],
      },
      {
        id: 'star',
        name: '星图业务系统',
        framework: 'FW-FIELD-MOBILE',
        modules: [
          { id: 'field-helper', name: '现场标识助手', framework: 'FW-FIELD-MOBILE' },
          { id: 'emergence', name: '涌现工作台', framework: 'FW-DATA-CANVAS' },
        ],
      },
    ],
    designs,
    frameworks,
    requirements: [],
    viewer: {
      designs: {},
      briefs: {},
    },
  };
}
