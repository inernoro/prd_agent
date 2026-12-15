/* CDS 设计自由画板与设计稿同库混排演示数据集（全部采用虚构站点与虚构人物，满足 G-08 隐私门禁） */
import type { DesignEntry, DesignFramework, DesignVersion, DesignWorkspace } from '../../../../src/shared/design-workspace';
import type { DesignBoardEntry } from './data-design';

export const PROJECT_ID = 'star-portal';
export const DEMO_TIME = '2026-12-14T09:30:00.000Z';
export const DEMO_ORIGIN = 'https://console.example.org';

function makeVersion(input: {
  version: number;
  title: string;
  group: string;
  framework: string;
  frameworkVersion: number;
  createdAt: string;
  publisher: { id: string; label: string };
  note: string;
  tags: string[];
  handoffPassed?: boolean;
}): DesignVersion {
  return {
    version: input.version,
    title: input.title,
    group: input.group,
    framework: input.framework,
    frameworkVersion: input.frameworkVersion,
    createdAt: input.createdAt,
    publisher: input.publisher,
    sourceCommit: '67dde5d5d35bbd68f3b873e5368532ec79db439d',
    sourceVerification: 'git',
    prototypeId: `art-proto-${input.version}`,
    rationale: '按系统框架出稿并通过程序交接核验。',
    note: input.note,
    tags: input.tags,
    decisionIds: [],
    resolves: {},
    screens: [
      {
        id: 'main',
        name: input.title,
        route: '#/design',
        viewport: 'desktop',
        themes: ['light', 'dark'],
        impl: '/design',
        entryReadySelector: '.cds-main',
      },
    ],
    acceptance: [],
    checks: { total: 6, passed: 6, items: [] },
    handoff: { status: input.handoffPassed === false ? 'failed' : 'passed', checkedAt: input.createdAt, cases: [] },
  };
}

export function createBoardDemoFrameworks(): DesignFramework[] {
  return [
    {
      id: 'FW-CDS-UI',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 5,
          title: 'CDS 公共界面框架',
          sourceCommit: '67dde5d5d35bbd68f3b873e5368532ec79db439d',
          at: '2026-12-12T10:00:00.000Z',
          by: '林岚',
          adoption: { at: '2026-12-12T11:00:00.000Z', by: '林岚' },
          material: { tokens: { accent: '#ea580c' }, rules: '### R-01 公共导航' },
          charter: {
            status: 'adopted',
            intent: '统一 CDS 控制台左轨、页头与高密度工程工作台体验。',
            problems: ['消除多模块壳体不一致'],
            nonGoals: ['不限制自由画板内部探索排版'],
            scope: { system: 'cds', modules: ['design', 'engineering-planning'] },
            owner: '林岚',
          },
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
          sourceCommit: '67dde5d5d35bbd68f3b873e5368532ec79db439d',
          at: '2026-12-12T10:00:00.000Z',
          by: '沈青',
          adoption: { at: '2026-12-12T11:00:00.000Z', by: '沈青' },
          material: { tokens: { accent: '#2563eb' }, rules: '### R-01 温润白纸表面' },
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
          sourceCommit: '67dde5d5d35bbd68f3b873e5368532ec79db439d',
          at: '2026-12-12T10:00:00.000Z',
          by: '周澈',
          adoption: { at: '2026-12-12T11:00:00.000Z', by: '周澈' },
          material: { tokens: { accent: '#7c3aed' }, rules: '### R-01 七档锁死字阶' },
        },
      ],
    },
    {
      id: 'FW-FIELD-MOBILE',
      projectId: PROJECT_ID,
      versions: [
        {
          version: 2,
          title: '现场作业移动端规范框架',
          sourceCommit: '67dde5d5d35bbd68f3b873e5368532ec79db439d',
          at: '2026-12-12T10:00:00.000Z',
          by: '顾言',
          adoption: { at: '2026-12-12T11:00:00.000Z', by: '顾言' },
          material: { tokens: { accent: '#1d4ed8' }, rules: '### R-01 单手主按钮' },
        },
      ],
    },
  ];
}

export function createBoardDemoDesigns(): DesignEntry[] {
  return [
    {
      id: 'DSN-0E5D8912',
      projectId: PROJECT_ID,
      designKey: 'cds/design-record',
      scope: { systemId: 'cds', moduleId: 'design' },
      frozen: 4,
      comments: [],
      runs: [],
      control: {
        state: 'waiting',
        mine: true,
        holder: { id: 'u-lin', label: '林岚', kind: 'person' },
        doing: '核对记录页复验差异',
        updatedAt: '2026-12-14T08:50:00.000Z',
      },
      versions: [
        makeVersion({
          version: 4,
          title: 'CDS 设计模块 · 过程记录与复验台账',
          group: 'CDS 设计与分支',
          framework: 'FW-CDS-UI',
          frameworkVersion: 5,
          createdAt: '2026-12-14T08:55:00.000Z',
          publisher: { id: 'agent-c', label: '设计智能体' },
          note: '结构化交付、验收与记录闭环台账。',
          tags: ['验收台账'],
        }),
      ],
    },
    {
      id: 'DSN-4A91C204',
      projectId: PROJECT_ID,
      designKey: 'map/defect-assist',
      scope: { systemId: 'map', moduleId: 'workbench' },
      reviewRequested: true,
      reviewers: [{ id: 'u-lin', label: '林岚' }],
      comments: [],
      runs: [],
      versions: [
        makeVersion({
          version: 3,
          title: 'MAP 缺陷管理 · 分享链接辅助修复确认流',
          group: 'MAP 协作工作台',
          framework: 'FW-MAP-ADMIN',
          frameworkVersion: 4,
          createdAt: '2026-12-14T08:15:00.000Z',
          publisher: { id: 'agent-a', label: '沈青' },
          note: '破坏性修复操作前由负责人二次确认。',
          tags: ['缺陷流'],
        }),
      ],
    },
    {
      id: 'DSN-88B310',
      projectId: PROJECT_ID,
      designKey: 'cds/branch-topology',
      scope: { systemId: 'cds', moduleId: 'design' },
      frozen: 6,
      implementedVersion: 6,
      comments: [],
      runs: [
        {
          id: 'RUN-88b310-v6',
          version: 6,
          target: 'installed',
          commit: '67dde5d5d35bbd68f3b873e5368532ec79db439d',
          createdAt: '2026-12-14T07:20:00.000Z',
          cells: [],
          verdict: 'passed',
          previewUrl: 'https://console.example.org/branches',
          signed: { by: '林岚', at: '2026-12-14T07:30:00.000Z', verdict: 'passed' },
          issues: {},
        },
      ],
      versions: [
        makeVersion({
          version: 6,
          title: 'CDS 分支预览 · 树状拓扑与部署诊断抽屉',
          group: 'CDS 设计与分支',
          framework: 'FW-CDS-UI',
          frameworkVersion: 5,
          createdAt: '2026-12-14T07:30:00.000Z',
          publisher: { id: 'u-lin', label: '林岚' },
          note: '推导背景关联画板: BRD-7E05（在三种早期布局中选定树状拓扑进入正式门禁）。',
          tags: ['拓扑', 'board:BRD-7E05'],
        }),
      ],
    },
    {
      id: 'DSN-7C3019',
      projectId: PROJECT_ID,
      designKey: 'map/visual-studio',
      scope: { systemId: 'map', moduleId: 'workbench' },
      frozen: 4,
      implementedVersion: 4,
      comments: [],
      runs: [
        {
          id: 'RUN-7c3019-v4',
          version: 4,
          target: 'installed',
          commit: '67dde5d5d35bbd68f3b873e5368532ec79db439d',
          createdAt: '2026-12-13T15:00:00.000Z',
          cells: [],
          verdict: 'passed',
          previewUrl: 'https://console.example.org/visual',
          signed: { by: '沈青', at: '2026-12-13T15:10:00.000Z', verdict: 'passed' },
          issues: {},
        },
      ],
      versions: [
        makeVersion({
          version: 4,
          title: 'MAP 视觉创作工作台 · 局部重绘与版本轴',
          group: 'MAP 协作工作台',
          framework: 'FW-MAP-ADMIN',
          frameworkVersion: 4,
          createdAt: '2026-12-13T15:10:00.000Z',
          publisher: { id: 'u-shen', label: '沈青' },
          note: '支持多图蒙版重绘与历史回溯。',
          tags: ['视觉工作台'],
        }),
      ],
    },
    {
      id: 'DSN-51E0A8',
      projectId: PROJECT_ID,
      designKey: 'map/mobile-acceptance',
      scope: { systemId: 'map', moduleId: 'mobile' },
      reviewRequested: false,
      frozen: 2,
      comments: [],
      runs: [],
      versions: [
        makeVersion({
          version: 2,
          title: '现场作业移动端 · 包材验收单手提交流',
          group: 'MAP 移动端重构',
          framework: 'FW-FIELD-MOBILE',
          frameworkVersion: 2,
          createdAt: '2026-12-12T16:00:00.000Z',
          publisher: { id: 'u-gu', label: '顾言' },
          note: '推导背景关联画板: BRD-9F2A。',
          tags: ['移动端', 'board:BRD-9F2A'],
        }),
      ],
    },
  ];
}

export function createDemoBoards(): DesignBoardEntry[] {
  return [
    {
      id: 'BRD-9F2A',
      projectId: PROJECT_ID,
      title: 'MAP 移动端首页 · 四方向 HTML 探索画板',
      scope: { systemId: 'map', moduleId: 'mobile' },
      group: 'MAP 移动端重构',
      createdAt: '2026-12-14T08:00:00.000Z',
      updatedAt: '2026-12-14T23:40:00.000Z',
      author: { id: 'u-lin', label: '林岚' },
      defaultLayout: 'row',
      deviceHint: '4 张移动端 HTML · 375×660',
      winnerFrameId: 'f-1b',
      notes: [
        {
          id: 'note-f-1a',
          title: '1a 基准 · 现状 1:1 还原',
          definition: '默认「首页 = 应用宫格 + 统计块」，非提案',
          approach: '四个等宽宫格纵向排队，保留全部 8 个入口',
          tradeoff: '首屏主次平均，用户第一眼不知道先处理哪件事',
          x: 40,
          y: 24,
          width: 375,
          height: 166,
          color: 'neutral',
          linkedFrameId: 'f-1a',
        },
        {
          id: 'note-f-1b',
          title: '1b 方向一 · 今日工作队列（已拍板）',
          definition: '首屏是「我今天的工作队列」，而非启动器',
          approach: '进行中任务占首屏主卡，常用应用收进底部快捷条',
          tradeoff: '低频工具退至二线，靠底部常驻条兜底可达性',
          x: 443,
          y: 24,
          width: 375,
          height: 166,
          color: 'neutral',
          linkedFrameId: 'f-1b',
        },
        {
          id: 'note-f-1c',
          title: '1c 方向二 · 我的 AI 团队工位表',
          definition: '把每个智能体拟人化为在岗成员工位卡',
          approach: '正在出图的成员放大成首卡，其余成员双列排布',
          tradeoff: '拟人化暗示智能体会自己接活，队列空闲时留白偏多',
          x: 846,
          y: 24,
          width: 375,
          height: 166,
          color: 'neutral',
          linkedFrameId: 'f-1c',
        },
        {
          id: 'note-f-1d',
          title: '1d 方向三 · 一句话派活（暖纸双态）',
          definition: '首屏即自然语言派活输入框，系统自动找人',
          approach: '输入框占上半屏，右上角支持暖纸浅色/深色即时切换',
          tradeoff: '空输入框对新成员有门槛，需配合高频提示词胶囊',
          x: 1249,
          y: 24,
          width: 375,
          height: 166,
          color: 'neutral',
          linkedFrameId: 'f-1d',
        },
      ],
      shares: [
        {
          id: 'shr-feishu-01',
          label: '飞书产品周会只读内嵌',
          createdAt: '2026-12-14T22:00:00.000Z',
          expiresAt: '2026-12-21T22:00:00.000Z',
          createdBy: { id: 'u-lin', label: '林岚' },
        },
      ],
      edges: [
        { id: 'edge-1a-1b', fromNode: 'f-1a', toNode: 'f-1b', label: '队列重构' },
      ],
      frames: [
        {
          id: 'f-1a',
          code: '1a',
          title: '现状 1:1 宫格基准',
          file: '1a-baseline-grid.html',
          x: 40,
          y: 212,
          width: 375,
          height: 660,
          template: 'mob-1a',
        },
        {
          id: 'f-1b',
          code: '1b',
          title: '方向一：今日工作队列',
          file: '1b-today-queue.html',
          x: 443,
          y: 212,
          width: 375,
          height: 660,
          template: 'mob-1b',
          votes: [
            { actorId: 'u-lin', label: '林岚', votedAt: '2026-12-14T22:10:00.000Z' },
            { actorId: 'u-shen', label: '沈青', votedAt: '2026-12-14T22:14:00.000Z' },
            { actorId: 'u-gu', label: '顾言', votedAt: '2026-12-14T22:20:00.000Z' },
          ],
          comments: [
            {
              id: 'bfc-1',
              actorId: 'u-shen',
              label: '沈青',
              body: '首屏 3 秒内就能看清待办主次，建议拍板按 1b 转入正式设计稿。',
              createdAt: '2026-12-14T22:15:00.000Z',
            },
            {
              id: 'bfc-2',
              actorId: 'u-gu',
              label: '顾言',
              body: '低频入口沉入底栏后新成员也不会迷路，赞同直接转正式待出稿需求。',
              createdAt: '2026-12-14T22:21:00.000Z',
            },
          ],
        },
        {
          id: 'f-1c',
          code: '1c',
          title: '方向二：AI 团队工位表',
          file: '1c-agent-team.html',
          x: 846,
          y: 212,
          width: 375,
          height: 660,
          template: 'mob-1c',
          votes: [{ actorId: 'u-zhou', label: '周澈', votedAt: '2026-12-14T22:18:00.000Z' }],
        },
        {
          id: 'f-1d',
          code: '1d',
          title: '方向三：一句话派活',
          file: '1d-prompt-entry.html',
          x: 1249,
          y: 212,
          width: 375,
          height: 660,
          template: 'mob-1d',
        },
      ],
    },
    {
      id: 'BRD-4C18',
      projectId: PROJECT_ID,
      title: 'LLMGW 实时遥测台 · 分栏追踪与路由热力双方案',
      scope: { systemId: 'llmgw', moduleId: 'telemetry' },
      group: 'LLMGW 模型网关',
      createdAt: '2026-12-13T18:00:00.000Z',
      updatedAt: '2026-12-14T23:30:00.000Z',
      author: { id: 'u-zhou', label: '周澈' },
      defaultLayout: 'row',
      deviceHint: '2 张桌面宽屏 HTML · 760×520',
      winnerFrameId: 'gw-a',
      notes: [
        {
          id: 'note-gw-a',
          title: '方案 A · 单次请求流式回执排障优先',
          definition: '面向研发排障的双栏实时流式调用链与上游回执审计台',
          approach: '左栏列出请求耗时与状态，右栏固定展示脱敏原始回执证据',
          tradeoff: '全局供应商流量配比退居顶部摘要指标',
          x: 40,
          y: 24,
          width: 760,
          height: 158,
          color: 'neutral',
          linkedFrameId: 'gw-a',
        },
        {
          id: 'note-gw-b',
          title: '方案 B · 全局多通道热力与自动降级优先',
          definition: '面向值班值守的供应商健康矩阵与 429 自动故障转移监控台',
          approach: '顶部四枚核心吞吐指标，中部三通道权重与健康热力柱',
          tradeoff: '查看单条上游回执需要二次点开抽屉',
          x: 828,
          y: 24,
          width: 760,
          height: 158,
          color: 'neutral',
          linkedFrameId: 'gw-b',
        },
      ],
      edges: [
        { id: 'edge-gw-ab', fromNode: 'gw-a', toNode: 'gw-b', label: '排障 vs 值守对照' },
      ],
      frames: [
        {
          id: 'gw-a',
          code: 'A',
          title: '双栏流式追踪与上游回执审计台',
          file: 'llmgw-split-audit.html',
          x: 40,
          y: 204,
          width: 760,
          height: 520,
          template: 'gw-split',
          votes: [
            { actorId: 'u-zhou', label: '周澈', votedAt: '2026-12-14T21:00:00.000Z' },
            { actorId: 'u-lin', label: '林岚', votedAt: '2026-12-14T21:05:00.000Z' },
          ],
        },
        {
          id: 'gw-b',
          code: 'B',
          title: '供应商拓扑路由矩阵与熔断热力台',
          file: 'llmgw-route-matrix.html',
          x: 828,
          y: 204,
          width: 760,
          height: 520,
          template: 'gw-matrix',
        },
      ],
    },
    {
      id: 'BRD-7E05',
      projectId: PROJECT_ID,
      title: 'CDS 分支运行台 · 早期树状 / 表格 / 泳道三布局草图',
      scope: { systemId: 'cds', moduleId: 'design' },
      group: 'CDS 设计与分支',
      createdAt: '2026-12-11T11:00:00.000Z',
      updatedAt: '2026-12-11T16:20:00.000Z',
      author: { id: 'u-lin', label: '林岚' },
      defaultLayout: 'freeform',
      deviceHint: '3 张桌面草图 HTML · 560×430',
      referencedByDesignId: 'DSN-88B310',
      winnerFrameId: 'cds-1',
      edges: [
        { id: 'edge-cds-12', fromNode: 'cds-1', toNode: 'cds-2', label: '树状 vs 表格对照' },
      ],
      frames: [
        { id: 'cds-1', code: '方案 1', title: '树状父子分支拓扑台', file: 'branch-tree.html', x: 40, y: 36, width: 560, height: 430, template: 'cds-tree' },
        { id: 'cds-2', code: '方案 2', title: '高密度紧凑状态表格', file: 'branch-table.html', x: 634, y: 88, width: 560, height: 430, template: 'cds-table' },
        { id: 'cds-3', code: '方案 3', title: '按环境阶段三泳道看板', file: 'branch-lanes.html', x: 1228, y: 22, width: 560, height: 430, template: 'cds-lanes' },
      ],
    },
  ];
}

export function createBoardDemoWorkspace(): DesignWorkspace & { boards: DesignBoardEntry[] } {
  return {
    projectId: PROJECT_ID,
    designs: createBoardDemoDesigns(),
    boards: createDemoBoards(),
    frameworks: createBoardDemoFrameworks(),
    requirements: [],
    systems: [
      {
        id: 'cds',
        name: 'CDS 交付控制面',
        framework: 'FW-CDS-UI',
        modules: [{ id: 'design', name: 'CDS 设计与分支' }],
      },
      {
        id: 'map',
        name: 'MAP 产品平台',
        framework: 'FW-MAP-ADMIN',
        modules: [
          { id: 'mobile', name: 'MAP 移动端重构' },
          { id: 'workbench', name: 'MAP 协作工作台' },
        ],
      },
      {
        id: 'llmgw',
        name: 'LLMGW 模型网关',
        framework: 'FW-LLMGW',
        modules: [{ id: 'telemetry', name: 'LLMGW 模型网关' }],
      },
    ],
    viewer: {
      firstVisitAt: '2026-12-01T00:00:00.000Z',
      lastVisitAt: DEMO_TIME,
      designs: {
        'DSN-0E5D8912': { version: 4 },
        'DSN-4A91C204': { version: 3 },
        'DSN-88B310': { version: 6 },
        'DSN-7C3019': { version: 4 },
        'DSN-51E0A8': { version: 2 },
      },
      briefs: {},
    },
    permissions: {
      write: true,
      feedback: true,
      frameworkPublish: true,
      handoffCheck: true,
      visual: true,
      review: true,
      sign: true,
      human: true,
      installedAcceptance: true,
      programRecheck: true,
      implementation: true,
      steward: true,
      actorId: 'u-lin',
    },
  };
}
