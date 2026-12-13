/* 演示工作区：完整注册 MAP (FW-MAP-ADMIN) · CDS (FW-CDS-UI) · LLMGW (FW-LLMGW) 三大系统框架及参照移动框架
 * 作为 design.json demoData 的标准输入之一（src/fixtures.ts + src/data-design.ts）。 */
import type { DesignEntry, DesignFramework, DesignVersion, DesignWorkspace } from '@shared/design-workspace';
import type { GovernanceTierId } from './data-design';

export const PROJECT_ID = 'star-portal';
export const DEMO_TIME = '2026-12-13T02:45:00.000Z';

/* 当前全局/工作台默认生效约束：宽松（支持三大系统框架同台并行探索与局部重构） */
export const DEFAULT_ACTIVE_GOVERNANCE_TIER: GovernanceTierId = 'loose';

export interface ModuleGovernanceBinding {
  id: string;
  targetType: '模块' | '稿件';
  systemLabel: 'MAP' | 'CDS' | 'LLMGW';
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
  pillar: '00 外壳与截图' | '01 原则与架构' | '02 设计规范' | '03 组件规范' | '04 通用状态';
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
    id: 'bind-framework-studio',
    targetType: '稿件',
    systemLabel: 'CDS',
    moduleName: 'CDS / 设计框架全景工作台（当前模块）',
    title: 'MAP · CDS · LLMGW 三大系统框架全景五画板工作台',
    designId: 'DSN-18841FB8',
    versionLabel: 'V3 · 当前生效',
    tier: 'loose',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: ['FW-MAP-ADMIN', 'FW-LLMGW'],
    supplements: ['三框架并行同台陈列：同时挂载 CDS 工程台、MAP 纸感标准与 LLMGW 遥测规范'],
    refactorScope: '重构常规单页签局促容器为 100vw 开放无限画板（全部 5 板全景阵列 + 便签导读卡）',
    gateSummary: '当前【宽松】规劝模式 · 框架作为高审美引导不作硬阻断，双主题可读性与四视口零裁切通过',
    updatedAt: '刚刚',
    owner: '林岚',
  },
  {
    id: 'bind-map-kb',
    targetType: '模块',
    systemLabel: 'MAP',
    moduleName: 'MAP / 知识库与周报秘书',
    title: '无框纸面文档列表、单行 34px 页头与流式生成进度',
    designId: 'DSN-MAP04',
    versionLabel: 'V4 · 实施基线',
    tier: 'strict',
    primaryFramework: 'FW-MAP-ADMIN',
    primaryVersion: 4,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过（R-01..R-30 全绿）· 主区最多一圈边、浅色纸面零发黄、LLM 流式零盲等',
    updatedAt: '12-13 01:20',
    owner: '苏航',
  },
  {
    id: 'bind-llmgw-logs',
    targetType: '模块',
    systemLabel: 'LLMGW',
    moduleName: 'LLMGW / 请求记录与调用链抽屉',
    title: '七档锁死字阶全宽遥测表与右侧 CallTrace 报文审计抽屉',
    designId: 'DSN-GW02',
    versionLabel: 'V2 · 实施基线',
    tier: 'strict',
    primaryFramework: 'FW-LLMGW',
    primaryVersion: 2,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过 · 七档字号零漂移、42em 阅读带与上游第三方响应脱敏落盘 100% 达标',
    updatedAt: '12-13 00:40',
    owner: '陈默',
  },
  {
    id: 'bind-planning',
    targetType: '稿件',
    systemLabel: 'CDS',
    moduleName: 'CDS / 工程规划',
    title: '工程规划时间线与债务提案采纳看板',
    designId: 'DSN-19B74',
    versionLabel: 'V2 · 正在实施',
    tier: 'standard',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: [],
    supplements: ['时间线里程碑甘特横条（框架未覆盖，模块专属增补）', '提案影响面对比折叠卡'],
    gateSummary: '标准门禁通过 · 56px 左轨与根令牌零覆盖，已登记 2 项模块专属增补组件',
    updatedAt: '12-12 21:40',
    owner: '陈默',
  },
  {
    id: 'bind-llmgw-sso',
    targetType: '模块',
    systemLabel: 'LLMGW',
    moduleName: 'MAP × LLMGW / 跨系统模型诊断嵌入式面板',
    title: '从 MAP 缺陷页一键展开对应请求网关 CallTrace 联动视图',
    designId: 'DSN-SSO09',
    versionLabel: 'V1 · 联调探索',
    tier: 'loose',
    primaryFramework: 'FW-MAP-ADMIN',
    primaryVersion: 4,
    parallelFrameworks: ['FW-LLMGW'],
    supplements: ['双系统并行：宿主沿用 MAP 温润纸面，抽屉内嵌 LLMGW 星云紫调用链拓扑组件'],
    refactorScope: '允许抽屉内局部切换黑曜石高对比代码块以对齐网关日志视觉记忆',
    gateSummary: '宽松规劝模式 · 双框架样式作用域隔离无串色，SSO 权限与脱敏审计通过',
    updatedAt: '12-12 23:10',
    owner: '陆遥',
  },
  {
    id: 'bind-account',
    targetType: '稿件',
    systemLabel: 'CDS',
    moduleName: 'CDS / 账号与多身份鉴权',
    title: '通行密钥绑定与高风险权限变更确认',
    designId: 'DSN-AC303',
    versionLabel: 'V2 · 已签收',
    tier: 'strict',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 3,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过（52/52 项）· 409 冲突态已通过 FWP-018 合入公共框架 v3',
    updatedAt: '12-12 18:20',
    owner: '周牧',
  },
];

export const INITIAL_FRAMEWORK_PROPOSALS: FrameworkProposalItem[] = [
  {
    id: 'FWP-021',
    frameworkId: 'FW-CDS-UI',
    pillar: '00 外壳与截图',
    title: '为每套框架 00 首页增加主干 CI 自动重拍实时基准截图流水线',
    fromDesign: 'DSN-18841FB8（框架工作台）',
    fromTier: 'strict',
    author: '林岚',
    createdAt: '12-13 02:30',
    status: 'pending',
    targetVersion: 'v4 候选',
    summary: '确保 MAP、CDS、LLMGW 每次修改公共导航或顶栏后，框架首页的实时截图与 DOM 解剖尺寸自动同步刷新，永不过期。',
  },
  {
    id: 'FWP-020',
    frameworkId: 'FW-MAP-ADMIN',
    pillar: '04 通用状态',
    title: '统一 MAP 与 CDS 的「超时结果不确定（锁死防重提）」共享组件契约',
    fromDesign: 'DSN-MAP04（严格模式）',
    fromTier: 'strict',
    author: '苏航',
    createdAt: '12-12 17:40',
    status: 'accepted',
    targetVersion: 'v5 候选',
    summary: '弱网或网关长耗时抖动时锁死原提交按钮并引导刷新核对服务端回执，跨三大系统共享同一套幂等交互语义。',
  },
  {
    id: 'FWP-018',
    frameworkId: 'FW-LLMGW',
    pillar: '03 组件规范',
    title: '沉淀 CallTraceFlow 上游故障转移拓扑块为跨系统可嵌入诊断原语',
    fromDesign: 'DSN-GW02（严格模式）',
    fromTier: 'strict',
    author: '陈默',
    createdAt: '12-10 11:20',
    status: 'merged',
    targetVersion: '已合入 v2',
    summary: '支持在 LLMGW 抽屉与 MAP 管理员排障面板中复用同一套脱敏上游响应对照视图。',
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
    rationale: '按所属系统框架规范构建。',
    spec: {},
    tags: [systemId, moduleId],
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
          title: 'CDS 自动交付平台框架',
          sourceCommit: '7f0f6e9ff3798985a79e55f64d6ea928b67452df',
          sourceVerification: 'git',
          at: '2026-11-22T10:00:00.000Z',
          by: '林岚',
          note: '首版提取 56px AppRail 公共壳与双主题基础色板。',
          material: {},
          adoption: { at: '2026-11-22T12:00:00.000Z', by: '林岚' },
        },
        {
          version: 2,
          title: 'CDS 自动交付平台框架',
          sourceCommit: 'b92a065e8b9abbdf7e5315f16ca1bdd6c4fd0c2f',
          sourceVerification: 'git',
          at: '2026-12-01T10:00:00.000Z',
          by: '林岚',
          note: '补齐 85% 标准全局尺度、Inter + JetBrains Mono 双字体分工与 375px 窄屏契约。',
          material: {},
          adoption: { at: '2026-12-01T11:00:00.000Z', by: '林岚' },
        },
        {
          version: 3,
          title: 'CDS 自动交付平台框架',
          sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
          sourceVerification: 'git',
          at: '2026-12-13T02:30:00.000Z',
          by: '林岚',
          note: '升级五画板体系：00 实时基准截图与外壳五要素约定、01 十大交互架构板块、02 双主题令牌与 32 图标、03 十四类活体组件、04 十态异常契约，并提供人读 + Agent 双契约。',
          material: {
            tokens: {
              colors: [
                { name: '主色 炽橙', light: '#E8620A', dark: '#FF7A33', use: '--primary' },
                { name: '工作区底', light: '#F4F5F8', dark: '#0D0F12', use: '--surface-base' },
                { name: '抬升卡片', light: '#FFFFFF', dark: '#181B20', use: '--surface-raised' },
                { name: '正常签收', light: '#2E8555', dark: '#3FB974', use: '--ok' },
                { name: '提醒琥珀', light: '#C4711C', dark: '#F09A3E', use: '--warn' },
                { name: '阻断异常红', light: '#C23A3A', dark: '#F06565', use: '--destructive' },
              ],
              typography: [
                { use: '主标题', size: 20, weight: 650 },
                { use: '区块标题', size: 16, weight: 650 },
                { use: '正文', size: 14, weight: 400 },
              ],
            },
            rules: '### R-01 公共导航\n### R-02 双主题和表面层级\n### R-03 字体和界面尺度\n### R-04 模块规则\n### R-07 窄屏的可达性\n### R-11 框架版本与对照依据',
            components: '14 类标准组件活标本',
            skeleton: '56px AppRail + 44px TopBar 实时截图与外壳约定',
          },
          charter: {
            status: 'adopted',
            intent: '面向自动交付、分支预览、工程规划与设计门禁验收的 85% 高密工程控制面标准。',
            problems: ['消除无截图无外壳约定的抽象框架', '根治多层灰框套娃与亮色漏黑底'],
            nonGoals: ['不替代 MAP 文档创作纸面与 LLMGW 全宽遥测日志表'],
            scope: { system: 'CDS 自动交付平台', modules: ['项目', '发布', '监控', '工程规划', '设计工作台'] },
            owner: '林岚 · 交付体验架构组',
          },
          adoption: { at: '2026-12-13T02:35:00.000Z', by: '林岚' },
        },
      ],
    },
    {
      id: 'FW-MAP-ADMIN',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 4,
          title: 'MAP 产品协作平台框架',
          sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
          sourceVerification: 'git',
          at: '2026-12-13T02:20:00.000Z',
          by: '苏航',
          note: '提炼自 .design/map-admin/rules.md（R-01..R-30）与 tokens.css：一叠纸三层明度、单行 34px SegmentPills 页头、最多一圈边、六档同心圆角与手机五槽两步新建动线。',
          material: {
            tokens: {
              colors: [
                { name: '主色 靛蓝', light: '#4F46E5', dark: '#8EA0FF', use: '--hosting-accent' },
                { name: '焦点 赤陶', light: '#D97757', dark: '#818CF8', use: '--border-focus' },
                { name: '纸面底色', light: '#F6F7F9', dark: '#141418', use: '--bg-base' },
                { name: '抬升白纸', light: '#FFFFFF', dark: '#1E1E24', use: '--bg-elevated' },
                { name: '完成翠绿', light: '#15803D', dark: '#22C55E', use: '--accent-fg-success' },
                { name: '异常珊瑚红', light: '#B91C1C', dark: '#F97066', use: '--hosting-danger' },
              ],
              typography: [
                { use: '文档标题', size: 24, weight: 700 },
                { use: '单行页头', size: 18, weight: 650 },
                { use: '阅读正文', size: 14, weight: 400 },
              ],
            },
            rules: '### R-11 一个面最多一圈边\n### R-12 单行 34px 页头\n### R-08 LLM 流式可视化\n### R-29 六档同心圆角\n### R-30 一叠白纸不发黄\n### R-24 手机五槽外壳',
            components: 'PageHeader / SegmentPills / ListPage / ContextMenu / MobileBottomSheet',
            skeleton: '退后一层纸感左栏 + 单行 34px 页头 + 无框铺满纸面',
          },
          charter: {
            status: 'adopted',
            intent: '围绕知识库、PRD、缺陷、周报与百宝箱智能体的温润纸感创作与团队协作标准。',
            problems: ['终结卡片套卡片与多余网格线', '保障 AI 长任务过程可视、离开不断连'],
            nonGoals: ['不约束作品广场海报与视觉创作自由画布的艺术表现'],
            scope: { system: 'MAP 产品平台 (prd-admin)', modules: ['知识库', '缺陷', '周报', '网页托管', '百宝箱', '移动端'] },
            owner: '苏航 · MAP 产品设计组',
          },
          adoption: { at: '2026-12-13T02:25:00.000Z', by: '苏航' },
        },
      ],
    },
    {
      id: 'FW-LLMGW',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 2,
          title: 'LLMGW 统一模型网关框架',
          sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
          sourceVerification: 'git',
          at: '2026-12-13T02:15:00.000Z',
          by: '陈默',
          note: '提炼自 llmgw/web/src/theme.css 与 ConsoleLayout.tsx：黑曜石底 + 星云紫、七档锁死字阶 SSOT、六组收敛侧栏、贴边全宽遥测表配 42em 阅读带与右侧 CallTrace 审计抽屉。',
          material: {
            tokens: {
              colors: [
                { name: '星云紫', light: '#6D28D9', dark: '#A78BFA', use: '--accent' },
                { name: '黑曜石底', light: '#F4F6F9', dark: '#03080A', use: '--bg-page' },
                { name: '抽屉抬升', light: '#F9FAFB', dark: '#11181D', use: '--bg-elevated' },
                { name: '2xx 健康绿', light: '#15803D', dark: '#22C55E', use: '--ok' },
                { name: '降级琥珀', light: '#A16207', dark: '#EAB308', use: '--warn' },
                { name: '阻断告警红', light: '#B91C1C', dark: '#EF4444', use: '--err' },
              ],
              typography: [
                { use: '页主标题', size: 20, weight: 700 },
                { use: '遥测大数', size: 17, weight: 650 },
                { use: '全宽表正文', size: 14, weight: 450 },
              ],
            },
            rules: '### R-01 六组收敛导航\n### R-02 七档锁死字阶 SSOT\n### R-03 全宽表与 42em 阅读带\n### R-04 抽屉深潜保留列表现场\n### R-05 上游原始响应脱敏审计',
            components: 'LogsView / CallTraceFlow / GenerationDetailsDrawer / AccessSnippetBar',
            skeleton: '6 组可折叠侧栏 + 贴边全宽请求记录表 + 右侧深影抽屉',
          },
          charter: {
            status: 'adopted',
            intent: '面向多租户模型路由、密钥治理、预算告警与毫秒级调用链路审计的高密度基础设施遥测标准。',
            problems: ['锁死七档字号解决各页忽大忽小', '收敛路由菜单并确保上游原始返回 100% 可回查'],
            nonGoals: ['不直接承载业务长文档写作'],
            scope: { system: 'LLM Gateway (llmgw/web)', modules: ['请求记录', '公开模型', '上游', '接入密钥', '预算与审计', '网关设置'] },
            owner: '陈默 · 模型网关基础设施组',
          },
          adoption: { at: '2026-12-13T02:18:00.000Z', by: '陈默' },
        },
      ],
    },
    {
      id: 'FW-FIELD-MOBILE',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 2,
          title: '标识助手 · 移动端参照框架',
          sourceCommit: '20fd404f2d70487d758dd3a788e2c04b057ae3b1',
          sourceVerification: 'git',
          at: '2026-12-11T15:00:00.000Z',
          by: '周牧',
          note: '1:1 收录现场扫码移动端四张设计原图：单手拇指主动作、口语人话对照、深海蓝配橙色与工厂中老年 elder 大字档。',
          material: {
            tokens: {
              colors: [
                { name: '深海蓝', light: '#1D4A74', dark: '#4D94D4', use: '主动作' },
                { name: '点缀橙', light: '#C97729', dark: '#F09B46', use: '下一步竖标' },
                { name: '页面浅灰底', light: '#F4F6F9', dark: '#0D1014', use: '背景' },
                { name: '合格绿', light: '#408A5C', dark: '#52B778', use: '已验收' },
                { name: '危险红', light: '#C2413A', dark: '#EE6B64', use: '拒绝作废' },
              ],
              typography: [
                { use: '主数字', size: 28, weight: 600 },
                { use: '导航标题', size: 17, weight: 600 },
                { use: '正文', size: 15, weight: 400 },
              ],
            },
            rules: '### R-01 三页签单手架构\n### R-02 户外强光对比度\n### R-03 中老年 elder 关怀档\n### R-04 服务端动作集驱动',
            components: '14 类现场扫码与验收活标本',
            skeleton: '工作台/待办/我的三槽底栏 + 固定动作底栏',
          },
          charter: {
            status: 'adopted',
            intent: '完整保留四张移动端规范原稿作为跨端现场作业参照基线。',
            problems: ['解决现场单手盲操与工厂中老年高可读诉求'],
            nonGoals: ['不用于桌面宽屏多列配置台'],
            scope: { system: '现场移动终端', modules: ['包材扫码验收', '差异处理', '移动审批'] },
            owner: '周牧 · 移动端体验组',
          },
          adoption: { at: '2026-12-11T16:00:00.000Z', by: '周牧' },
        },
      ],
    },
  ];

  const designs: DesignEntry[] = [
    makeDraft('DSN-18841FB8', 'cds/framework-system', 'MAP · CDS · LLMGW 三大系统框架全景五画板工作台', 3, 'FW-CDS-UI', 3, 'cds', 'design'),
    makeDraft('DSN-MAP04', 'map/knowledge-paper', 'MAP 知识库无框纸面列表与流式周报协作', 4, 'FW-MAP-ADMIN', 4, 'map', 'knowledge', 4),
    makeDraft('DSN-GW02', 'llmgw/request-trace', 'LLMGW 请求记录全宽表与 CallTrace 报文抽屉', 2, 'FW-LLMGW', 2, 'llmgw', 'logs', 2),
    makeDraft('DSN-19B74', 'cds/engineering-planning', '工程规划时间线与债务提案采纳看板', 2, 'FW-CDS-UI', 3, 'cds', 'planning', 2),
    makeDraft('DSN-SSO09', 'map/llmgw-trace-drawer', 'MAP × LLMGW 跨系统模型诊断嵌入式面板', 1, 'FW-MAP-ADMIN', 4, 'map', 'diagnostics'),
    makeDraft('DSN-AC303', 'cds/account-auth', 'CDS 账号通行密钥与高风险改密确认', 2, 'FW-CDS-UI', 3, 'cds', 'account', 2),
  ];

  return {
    projectId: PROJECT_ID,
    canWrite: true,
    permissions: {
      actorId: 'u-lin',
      actorLabel: '林岚',
      designPublish: true,
      frameworkPublish: true,
      steward: true,
      review: true,
      comment: true,
      feedback: true,
      implementation: true,
      wayPublish: true,
    },
    viewer: { designs: {} },
    systems: [
      {
        id: 'map',
        name: 'MAP 产品协作平台',
        modules: [
          { id: 'knowledge', name: '知识库与周报' },
          { id: 'diagnostics', name: '跨系统模型诊断' },
        ],
      },
      {
        id: 'cds',
        name: 'CDS 自动交付平台',
        modules: [
          { id: 'design', name: '设计工作台' },
          { id: 'planning', name: '工程规划' },
          { id: 'account', name: '账号与鉴权' },
        ],
      },
      {
        id: 'llmgw',
        name: 'LLMGW 统一模型网关',
        modules: [
          { id: 'logs', name: '请求记录与审计' },
          { id: 'routing', name: '公开模型与上游' },
        ],
      },
    ],
    requirements: [],
    frameworks,
    designs,
  };
}
