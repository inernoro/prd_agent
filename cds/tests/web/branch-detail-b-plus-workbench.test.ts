import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { drawerTabs, resolveDrawerTabShortcutIndex } from '../../web/src/components/branch/drawerTabs.js';
import { isSameCommitSha } from '../../web/src/components/branch/BranchCommitsLedger.js';
import {
  mergeRuntimeOverrideFields,
  resolveSingleServiceSseOutcome,
} from '../../web/src/components/branch/BranchServiceMaintenanceBar.js';
import { OverviewPanel, seedMetricSeries } from '../../web/src/components/branch/OverviewPanel.js';
import { humanizeDbProbeError } from '../../web/src/components/branch/DbProbePanel.js';
import { ActiveDeployment } from '../../web/src/components/deployment/ActiveDeployment.js';
import {
  classifyServiceLogLine,
  formatCompactServicePillLabel,
  formatMongoTargetLabel,
  formatResourceChipPresentation,
  formatResourceHeadingWithPort,
  formatResourcePermissionRoleLabel,
  ResourceOverview,
  ServiceLogsPanel,
  VariablesPanel,
} from '../../web/src/components/BranchDetailDrawer.js';

const SRC = path.resolve(__dirname, '../../web/src');
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), 'utf8');
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

describe('分支详情 B+ 六域工业工作台契约', () => {
  it('页签表升级为六大 MECE 语义域且保持原有 key 兼容', () => {
    expect(drawerTabs.map((t) => [t.key, t.label])).toEqual([
      ['overview', '总览'],
      ['run', '架构与副本'],
      ['deployments', '部署与版本'],
      ['logs', '日志'],
      ['services', '数据存储'],
      ['config', '配置'],
    ]);
  });

  it('底部动作栏六个页签全程常驻（移除 activeTab !== services 的卸载条件，消除跳动）', () => {
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    expect(drawer).not.toMatch(/branch\s*&&\s*activeTab\s*!==\s*'services'/);
    expect(drawer).toMatch(/\{branch\s*\?\s*\(\s*<footer className="cds-branch-detail-footer flex shrink-0/);
  });

  it('支持同源标准/宽屏双档抽屉切换，同时完整保留详情页入口与所有既有核心组件', () => {
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    expect(drawer).toContain('data-testid="drawer-wide-toggle"');
    expect(drawer).toContain('md:w-[min(96vw,90rem)] md:border-l');
    expect(drawer).toContain('md:w-2/3 md:border-l');
    expect(drawer).toContain('<a href={fullPageHref}>');

    for (const preservedComponent of [
      '<OverviewPanel',
      '<RelationCard',
      '<ReplicaSetPanel',
      '<BranchServiceMaintenanceBar',
      '<ActiveDeployment',
      '<HistoryRow',
      '<BranchCommitsLedger',
      '<DeploymentRunLedger',
      '<DeploymentVersionLedger',
      '<ResourceConsole',
      '<VariablesPanel',
      '<ReferencesPanel',
      '<EffectiveConfigPanel',
      '<SettingsPanel',
      '<DbProbePanel',
      '<IndexCatalogPanel',
      '<ExtraServicesPanel',
      '<BranchDbKeepList',
      '<WebEntryConfigDialog',
    ]) {
      expect(drawer, `不允许丢失既有功能组件 ${preservedComponent}`).toContain(preservedComponent);
    }
  });

  it('总览首屏提升多子域入口直达胶囊，并在服务行提供日志与操控快捷入口', () => {
    const html = renderToStaticMarkup(
      createElement(OverviewPanel, {
        services: [
          { profileId: 'admin', containerName: 'cds-main-admin', status: 'running' },
          { profileId: 'api', containerName: 'cds-main-api', status: 'running' },
        ],
        running: true,
        lifecycle: 'running',
        branchName: 'main',
        commitSha: 'e34ec02a56cbf6f107ca4489dbd450ee6816b4e8',
        entries: [
          { name: 'PRD Agent', url: 'https://main-prd-agent.miduo.org', primary: true },
          { name: 'LLM Gateway', url: 'https://llmgw-main-prd-agent.miduo.org', subdomain: 'llmgw' },
        ],
        deployments: [],
        metricSeries: {},
        metricsReady: true,
        replicaSummary: '单副本',
        infraSummary: 'MongoDB 8 · Redis 7',
        now: Date.now(),
        windowMinutes: 30,
        onRefreshMetrics: () => {},
        onOpenServiceLogs: () => {},
        onOpenServiceRuntime: () => {},
      }),
    );
    expect(html).toContain('data-testid="kpi-secondary-entries"');
    expect(html).toContain('LLM Gateway');
    expect(html).toContain('查看 api 容器日志');
    expect(html).toContain('在架构与副本中定位并操控 api');
  });

  it('提交 SHA 比较兼容短哈希与完整哈希', () => {
    expect(isSameCommitSha('e34ec02a56cbf6f107ca4489dbd450ee6816b4e8', 'e34ec02')).toBe(true);
    expect(isSameCommitSha('e34ec02', 'e34ec02a56cbf6f107ca4489dbd450ee6816b4e8')).toBe(true);
    expect(isSameCommitSha('e34ec02', 'b4a716e')).toBe(false);
    expect(isSameCommitSha('', 'e34ec02')).toBe(false);
  });

  it('单容器运行时参数覆写保存时完整保留 readinessProbe / resources / dbInit 等非本面板字段，并主动省略 subdomain / webEntry 交由后端保留', () => {
    const merged = mergeRuntimeOverrideFields(
      {
        dockerImage: 'old/image:1',
        readinessProbe: { path: '/healthz', timeoutSeconds: 10 },
        resources: { memoryMB: 2048, cpus: 2 },
        dbInit: { mode: 'seed' },
        dbScope: 'per-branch',
        subdomain: 'llmgw',
        webEntry: { enabled: true, name: 'LLM Gateway' },
      },
      {
        dockerImage: '',
        command: 'dotnet PrdAgent.Api.dll',
        containerPort: 8080,
        pathPrefixes: ['/api/'],
        startupSignal: 'Now listening on',
      },
    );
    expect(merged).toEqual({
      command: 'dotnet PrdAgent.Api.dll',
      containerPort: 8080,
      pathPrefixes: ['/api/'],
      startupSignal: 'Now listening on',
      readinessProbe: { path: '/healthz', timeoutSeconds: 10 },
      resources: { memoryMB: 2048, cpus: 2 },
      dbInit: { mode: 'seed' },
      dbScope: 'per-branch',
    });
    expect('subdomain' in merged).toBe(false);
    expect('webEntry' in merged).toBe(false);
  });

  it('单服务 SSE 重部署严格依据终态事件判定成败，拒绝假阳性成功提示', () => {
    expect(resolveSingleServiceSseOutcome([{ event: 'step', data: { title: 'building' } }], 'api')).toEqual({
      ok: false,
      message: 'api 部署流在收到终态前中断，请查看容器日志确认状态',
    });
    expect(
      resolveSingleServiceSseOutcome(
        [{ event: 'complete', data: { ok: false, message: '容器启动超时' } }],
        'api',
      ),
    ).toEqual({
      ok: false,
      message: '容器启动超时',
    });
    expect(
      resolveSingleServiceSseOutcome(
        [{ event: 'error', data: { message: '构建退出码 1' } }],
        'api',
      ),
    ).toEqual({
      ok: false,
      message: '构建退出码 1',
    });
    expect(
      resolveSingleServiceSseOutcome(
        [{ event: 'complete', data: { ok: true, operationStatus: 'merged' } }],
        'api',
      ),
    ).toEqual({
      ok: true,
      acceptedStatus: 'merged',
    });
    expect(
      resolveSingleServiceSseOutcome(
        [{ event: 'complete', data: { ok: true } }],
        'api',
      ),
    ).toEqual({
      ok: true,
      acceptedStatus: null,
    });
  });

  it('配置待生效提示仅在重新部署后清除（不被原地 restart 或 stop 误清），且服务焦点请求在消费后即释放', () => {
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    expect(drawer).toContain("if (action === 'deploy')");
    expect(drawer).not.toContain("if (action === 'deploy' || action === 'stop')");
    expect(drawer).toContain('onFocusConsumed={() => setMaintenanceFocusProfileId(null)}');
  });

  it('日志页签桌面端锁定视窗高度由内部终端滚动，且彻底清除 bg-black 半透明灰泥背景', () => {
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    const activeDeployment = stripComments(read('components/deployment/ActiveDeployment.tsx'));

    expect(drawer).toContain("activeTab === 'logs' ? 'pb-0 md:flex md:flex-col md:overflow-hidden' : 'pb-8'");
    expect(drawer).toContain("activeTab === 'logs' ? 'flex min-h-full flex-col md:h-full md:min-h-0 md:flex-1' : undefined");
    expect(drawer).not.toContain('bg-black/35');
    expect(activeDeployment).not.toContain('bg-black/80');
    expect(activeDeployment).not.toContain('text-slate-');
    expect(drawer).toContain('bg-[hsl(var(--code-bg))]');
    expect(drawer).toContain('text-[hsl(var(--code-fg))]');
    expect(activeDeployment).toContain('bg-[hsl(var(--code-bg))]');
    expect(activeDeployment).toContain('text-[hsl(var(--code-fg))]');
    expect(drawer).toContain('基准容器');
    expect(drawer).toContain('对照容器');
  });

  it('ServiceLogsPanel 渲染双主题代码底色、行数统计、异常检出计数与语义高亮', () => {
    const html = renderToStaticMarkup(
      createElement(ServiceLogsPanel, {
        service: { profileId: 'api', containerName: 'cds-main-api', hostPort: 5000, status: 'running' },
        state: {
          status: 'ok',
          profileId: 'api',
          logs: [
            '2026-12-16T04:00:01Z INFO Server listening on :5000',
            '2026-12-16T04:00:02Z WARN Slow query 620ms',
            '2026-12-16T04:00:03Z ERROR Unhandled exception in /api/chat',
          ].join('\n'),
        },
      }),
    );
    expect(html).toContain('bg-[hsl(var(--code-bg))]');
    expect(html).toContain('共 3 行');
    expect(html).toContain('检出 2 条异常/警告');
    expect(html).toContain('仅看异常');
    expect(html).toContain('自动折行');
    expect(html).toContain('跳至最新');
    expect(html).toContain('text-bad');
    expect(html).toContain('text-[hsl(var(--warn-ink))]');
    expect(html).toContain('text-[hsl(var(--ok-ink))]');
  });

  it('页签快捷键兼容 macOS Option 符号输出与 AZERTY Shift 数字行，且双屏对照采用共享顶栏行对齐', () => {
    expect(
      resolveDrawerTabShortcutIndex({
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        code: 'Digit1',
        key: '¡',
      }),
    ).toBe(0);
    expect(
      resolveDrawerTabShortcutIndex({
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: true,
        code: 'Digit4',
        key: '4',
      }),
    ).toBe(3);
    expect(
      resolveDrawerTabShortcutIndex({
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        code: 'Digit9',
        key: '9',
      }),
    ).toBeNull();
    expect(
      resolveDrawerTabShortcutIndex({
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        code: 'Digit2',
        key: '2',
      }),
    ).toBeNull();

    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    const css = stripComments(read('index.css'));
    expect(drawer).toContain('skipNextTabScrollResetRef');
    expect(drawer).toContain('md:grid-rows-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]');
    expect(drawer).toContain('lg:grid-rows-[auto_minmax(0,1fr)]');
    expect(drawer).toContain('enclosingDialog !== panel.parentElement');
    expect(css).toContain(':where(.cds-branch-detail-drawer)');
    expect(css).toContain(':not(.font-semibold, .font-bold)');
  });

  it('结构化日志分级识别兼容各类栈异常头与无空格中文告警，并避免否定句（无异常 / not ready）误判', () => {
    expect(classifyServiceLogLine('2026-12-16T04:00:00Z INFO 健康检查通过，无异常，0 errors')).toBe('normal');
    expect(classifyServiceLogLine('2026-12-16T04:00:01Z INFO Upstream worker not ready yet')).toBe('normal');
    expect(classifyServiceLogLine('System.NullReferenceException: Object reference not set to an instance of an object.')).toBe('error');
    expect(classifyServiceLogLine('java.lang.NullPointerException: boom')).toBe('error');
    expect(classifyServiceLogLine('Traceback (most recent call last):')).toBe('error');
    expect(classifyServiceLogLine('Exception in thread "main"')).toBe('error');
    expect(classifyServiceLogLine('服务启动失败，无警告')).toBe('error');
    expect(classifyServiceLogLine('出现警告：连接池接近上限')).toBe('warn');
    expect(classifyServiceLogLine('2026-12-16T04:00:02Z WARN [MongoPool] Slow query 684ms')).toBe('warn');
    expect(classifyServiceLogLine('2026-12-16T04:00:03Z ERROR Unhandled exception: Timeout')).toBe('error');
    expect(classifyServiceLogLine('2026-12-16T04:00:04Z INFO Server listening on :5000')).toBe('ok');
  });

  it('桌面端主从无缝切换：抽屉外层不吞噬左侧卡片点击，顶栏提供上下分支步进，且深链自动开启仅看异常', () => {
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    expect(drawer).toContain('md:pointer-events-none');
    expect(drawer).toContain('data-testid="drawer-branch-nav"');
    expect(drawer).toContain('aria-label="部署事实更新时间"');

    const seededHtml = renderToStaticMarkup(
      createElement(ServiceLogsPanel, {
        service: { profileId: 'api', containerName: 'cds-main-api', hostPort: 5000, status: 'error' },
        issueSeed: { nonce: 1, enabled: true },
        state: {
          status: 'ok',
          profileId: 'api',
          logs: [
            '2026-12-16T04:00:01Z INFO Server starting',
            '2026-12-16T04:00:02Z WARN Connection retry #1',
            '2026-12-16T04:00:03Z ERROR Crash loop backoff',
          ].join('\n'),
        },
      }),
    );
    expect(seededHtml).toContain('异常 2 / 3 行');
    expect(seededHtml).toContain('仅看异常 (2)');
    expect(seededHtml).not.toContain('Server starting');
    expect(seededHtml).toContain('Crash loop backoff');
  });

  it('详情内部组件重构：消除全部原生 window.prompt，提供部署版本态势条/子视图切换、内联数据工作台与变量来源筛选胶囊', () => {
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    expect(drawer).not.toContain('window.prompt(');
    expect(drawer).toContain('<ResourcePromptDialog');
    expect(drawer).toContain('data-testid="deployments-posture-strip"');
    expect(drawer).toContain('data-testid="deployments-subview-tabs"');
    expect(drawer).toContain('data-testid="inline-mongo-workbench"');
    expect(drawer).toContain('data-testid="inline-sql-workbench"');
    expect(drawer).toContain('data-testid="env-source-filter-pills"');
    expect(drawer).toContain('分支元信息与动作');

    const overviewHtml = renderToStaticMarkup(
      createElement(OverviewPanel, {
        services: [
          { profileId: 'admin', containerName: 'cds-main-admin', status: 'running' },
        ],
        running: true,
        lifecycle: 'running',
        branchName: 'main',
        commitSha: 'e34ec02a56cbf6f107ca4489dbd450ee6816b4e8',
        entries: [
          { name: 'PRD Agent', url: 'https://main-prd-agent.miduo.org', primary: true },
          { name: 'LLM Gateway', url: 'https://llmgw-main-prd-agent.miduo.org', subdomain: 'llmgw' },
        ],
        deployments: [],
        metricSeries: {},
        metricsReady: true,
        replicaSummary: '单副本',
        infraSummary: 'MongoDB 8',
        now: Date.now(),
        windowMinutes: 30,
        onRefreshMetrics: () => {},
      }),
    );
    expect(overviewHtml).toContain('复制主入口链接');
    expect(overviewHtml).toContain('展开入口卡片矩阵');
  });

  it('分支列表联动：状态胶囊筛选、容量计量、即时过滤与紧凑巡检视图、批量操作栏及无卸载抽屉复用', () => {
    const listPage = stripComments(read('pages/BranchListPage.tsx'));
    const skeletons = stripComments(read('components/skeletons/PageSkeletons.tsx'));

    expect(listPage).toContain('data-branch-status-filter=');
    expect(listPage).toContain('data-testid="branch-capacity-pill"');
    expect(listPage).toContain('data-testid="branch-quick-filter-bar"');
    expect(listPage).toContain('data-testid="branch-batch-toggle"');
    expect(listPage).toContain('data-testid="branch-density-switcher"');
    expect(listPage).toContain('data-testid="branch-compact-table"');
    expect(listPage).toContain('data-testid="branch-bulk-action-bar"');
    expect(listPage).toContain('openBranchFailureLogs');
    expect(listPage).not.toContain('key={detailDrawerBranchId}');
    expect(skeletons).toContain('mb-4 flex h-8 items-center justify-between gap-2');
  });

  it('数据存储与各子页签深度易用性重构：3x2 实例操控舱、按运行态自适应启停按钮、总览首屏服务矩阵、日志就地重部署与百项变量按域分组', () => {
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));

    // 1. 彻底移除开发内部备忘与伪造的 RESOURCE_HOST 占位变量名
    expect(drawer).not.toContain('mysqldump/mysqlpump');
    expect(drawer).not.toContain("'RESOURCE_HOST'");
    expect(drawer).not.toContain("'RESOURCE_PORT'");
    expect(drawer).toContain("selectedResource.status !== 'running'");
    expect(drawer).toContain('原始构建操作日志归档');

    // 2. 数据存储 -> 概览渲染高频任务直达栏、3x2 可复制事实矩阵与消费服务胶囊卡
    const resourceOverviewHtml = renderToStaticMarkup(
      createElement(ResourceOverview, {
        resource: {
          id: 'infra-mongodb',
          branchId: 'main',
          kind: 'database',
          source: 'infra',
          runtime: 'MongoDB',
          displayName: 'MongoDB :10001',
          serviceName: 'MongoDB 8',
          containerName: 'cds-infra-mongodb',
          status: 'running',
          access: 'internal',
          port: 10001,
          containerPort: 27017,
          internalUrl: 'mongodb://cds-infra-mongodb:27017',
          envKeys: ['MongoDB__ConnectionString', 'MongoDB__DatabaseName'],
          consumers: ['api', 'llmgw', 'llmgw-serve'],
          dependsOn: [],
        },
        branchName: 'main',
        onSwitchTab: () => {},
        onCopy: async () => {},
        onOpenConfigVariables: () => {},
      }),
    );
    expect(resourceOverviewHtml).toContain('data-testid="resource-overview-cockpit"');
    expect(resourceOverviewHtml).toContain('浏览与查询数据');
    expect(resourceOverviewHtml).toContain('连接与本地通行证');
    expect(resourceOverviewHtml).toContain('克隆与快照备份');
    expect(resourceOverviewHtml).toContain('mongodb://cds-infra-mongodb:27017');
    expect(resourceOverviewHtml).toContain('宿主机映射端口');
    expect(resourceOverviewHtml).toContain('2 个注入键');
    expect(resourceOverviewHtml).toContain('消费此资源的分支服务（3）');
    expect(resourceOverviewHtml).toContain('llmgw-serve');

    // 3. 总览首屏直出运行服务矩阵（含实时 CPU/内存读数与日志/操控按钮）及遥测视角筛选栏
    const now = Date.now();
    const overviewHtml = renderToStaticMarkup(
      createElement(OverviewPanel, {
        services: [
          { profileId: 'admin', containerName: 'cds-main-admin', status: 'running' },
          { profileId: 'api', containerName: 'cds-main-api', status: 'running' },
          { profileId: 'worker', containerName: 'cds-main-worker', status: 'stopped' },
        ],
        running: true,
        lifecycle: 'running',
        branchName: 'main',
        commitSha: '76b0689b8ccbf6f107ca4489dbd450ee6816b4e8',
        entries: [{ name: 'PRD Agent', url: 'https://main-prd-agent.miduo.org', primary: true }],
        deployments: [],
        metricSeries: {
          api: seedMetricSeries([
            { cpuPercent: 18.4, memUsedBytes: 512 * 1024 * 1024, rxRate: 1024, txRate: 512 },
            { cpuPercent: 20.1, memUsedBytes: 512 * 1024 * 1024, rxRate: 2048, txRate: 1024 },
          ]),
        },
        liveStats: {
          api: { cpuPercent: 21.5, memUsedBytes: 512 * 1024 * 1024, memLimitBytes: 2048 * 1024 * 1024, netRxBytes: 0, netTxBytes: 0 },
        },
        metricsReady: true,
        replicaSummary: '单副本',
        infraSummary: 'MongoDB 8 · Redis 7',
        now,
        windowMinutes: 30,
        onRefreshMetrics: () => {},
        onOpenServiceLogs: () => {},
        onOpenServiceRuntime: () => {},
      }),
    );
    expect(overviewHtml).toContain('data-testid="kpi-services-strip"');
    expect(overviewHtml).toContain('data-testid="telemetry-focus-tabs"');
    expect(overviewHtml).toContain('21.5% · 512 MiB');

    // 4. 容器日志工具栏提供就地「重部署此容器」与「运行参数」快捷入口
    const logsHtml = renderToStaticMarkup(
      createElement(ServiceLogsPanel, {
        service: { profileId: 'api', containerName: 'cds-main-api', hostPort: 5000, status: 'running' },
        state: { status: 'ok', profileId: 'api', logs: '2026-12-17T01:00:00Z ERROR Database timeout' },
        onRedeployService: () => {},
        onOpenServiceRuntime: () => {},
      }),
    );
    expect(logsHtml).toContain('data-testid="redeploy-current-log-service"');
    expect(logsHtml).toContain('重部署此容器');
    expect(logsHtml).toContain('运行参数');

    // 5. 配置 -> 生效变量在 >=10 项时提供按域分组，并自动置顶展开含本分支覆盖的前缀组
    const varsHtml = renderToStaticMarkup(
      createElement(VariablesPanel, {
        canManageConsole: true,
        state: {
          status: 'ok',
          data: {
            branchId: 'main',
            total: 11,
            bySource: { branch: 1, project: 8, 'cds-builtin': 2 },
            variables: [
              { key: 'CDS_HOST', value: 'cds.miduo.org', source: 'cds-builtin', isSecret: false },
              { key: 'CDS_BRANCH', value: 'main', source: 'cds-builtin', isSecret: false },
              { key: 'MongoDB__ConnectionString', value: '••••', source: 'project', isSecret: true },
              { key: 'MongoDB__DatabaseName', value: 'prd_agent_branch', source: 'branch', isSecret: false },
              { key: 'Redis__ConnectionString', value: 'redis:6379', source: 'project', isSecret: false },
              { key: 'Redis__DefaultDb', value: '0', source: 'project', isSecret: false },
              { key: 'Jwt__Issuer', value: 'map', source: 'project', isSecret: false },
              { key: 'Jwt__Audience', value: 'map-web', source: 'project', isSecret: false },
              { key: 'LLMGW__Endpoint', value: 'http://llmgw:8080', source: 'project', isSecret: false },
              { key: 'LLMGW__TimeoutSeconds', value: '120', source: 'project', isSecret: false },
              { key: 'ASPNETCORE_ENVIRONMENT', value: 'Production', source: 'project', isSecret: false },
            ],
          },
        },
        revealedValues: new Map(),
        onToggleReveal: () => {},
        onCopySecret: () => {},
        query: '',
        onQuery: () => {},
        onRefresh: () => {},
        branchId: 'main',
        projectId: 'prd-agent',
        editorOpen: false,
        onToggleEditor: () => {},
        onEnvChanged: () => {},
        onToast: () => {},
      }),
    );
    expect(varsHtml).toContain('data-testid="env-group-toggle"');
    expect(varsHtml).toContain('按域分组');
    expect(varsHtml).toContain('1 项本分支覆盖');
    expect(varsHtml.indexOf('MongoDB')).toBeLessThan(varsHtml.indexOf('CDS_HOST'));

    // 6. 权限徽标完整区分 admin / developer / member，SSH 折叠面板不使用受控 open={Boolean(sshGuide)}，且单屏与对照双屏均接入就地重部署
    expect(formatResourcePermissionRoleLabel('admin')).toBe('系统管理员');
    expect(formatResourcePermissionRoleLabel('developer')).toBe('开发者权限');
    expect(formatResourcePermissionRoleLabel('member')).toBe('只读成员');
    expect(formatResourcePermissionRoleLabel(null)).toBe('权限待确认');
    expect(drawer).not.toContain('open={Boolean(sshGuide)}');
    expect(drawer).toContain('outcome.acceptedStatus');
    expect(drawer).toContain('pendingQueuedLogRefreshesRef');
    expect(drawer).toContain('refreshVisibleContainerLogsForProfile');
    expect((drawer.match(/onRedeployService=\{/g) || []).length).toBe(3);
  });

  it('六项用户体验闭环：主从自适应导览轨与搜分支、Redis多实例区分、Mongo标题去重、配置继承零矛盾、停机单卡合并、架构联动与日志跟随', () => {
    const css = stripComments(read('index.css'));
    const listPage = stripComments(read('pages/BranchListPage.tsx'));
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    const effectiveCfg = stripComments(read('components/branch/EffectiveConfigPanel.tsx'));
    const refsPanel = stripComments(read('components/branch/ReferencesPanel.tsx'));
    const archStage = stripComments(read('components/branch/RuntimeArchitectureStage.tsx'));
    const maintBar = stripComments(read('components/branch/BranchServiceMaintenanceBar.tsx'));
    const commitsLedger = stripComments(read('components/branch/BranchCommitsLedger.tsx'));
    const branchesRoute = stripComments(fs.readFileSync(path.resolve(SRC, '../../src/routes/branches.ts'), 'utf8'));

    // P0-1: 左侧 1/3 主从同屏导览轨（宽屏模式自动解开） + 抽屉顶栏可搜索分支快切器
    expect(css).toContain('.cds-branch-master-rail');
    expect(css).toContain('66.6667vw');
    expect(listPage).toContain('cds-branch-master-rail');
    expect(listPage).toContain('!drawerEffectiveWide');
    expect(drawer).toContain('onEffectiveWideChange');
    expect(drawer).toContain('data-testid="drawer-branch-picker-trigger"');
    expect(drawer).toContain('data-testid="drawer-branch-picker-popover"');
    expect(maintBar).toContain('syncTimerRef');
    expect(commitsLedger).toContain('不在最近');
    expect(branchesRoute).toContain('REDIS_NON_PAYLOAD_VERBS');
    expect(branchesRoute).toContain('git merge-base --is-ancestor');

    // P0-2: 多实例资源芯片区分名称、标题不重复追加端口、Mongo 占位符收敛为中文引导
    expect(formatResourceChipPresentation({
      serviceName: '临时页面验收独立缓存 20261115',
      displayName: 'Redis :14464',
      runtime: 'Redis',
      port: 14464,
      containerPort: 6379,
    })).toEqual({
      title: '临时页面验收独立缓存 20261115',
      subtitle: 'Redis · :14464',
    });
    expect(formatResourceChipPresentation({
      serviceName: 'MongoDB 8',
      displayName: 'MongoDB :10001',
      runtime: 'MongoDB',
      port: 10001,
      containerPort: 27017,
    })).toEqual({
      title: 'MongoDB 8',
      subtitle: ':10001',
    });
    expect(formatResourceHeadingWithPort({
      displayName: 'MongoDB :10001',
      serviceName: 'MongoDB 8',
      port: 10001,
      containerPort: 27017,
    })).toBe('MongoDB :10001');
    expect(formatMongoTargetLabel('-', '-', true)).toBe('正在读取数据库列表…');
    expect(formatMongoTargetLabel('-', '-', false)).toBe('尚未选择数据库');
    expect(formatMongoTargetLabel('prdagent', '-', false)).toBe('prdagent（请选择或暂无集合）');
    expect(formatMongoTargetLabel('prdagent', 'users', false)).toBe('prdagent.users');
    expect(drawer).toContain('data-testid="mongo-collection-filter"');

    // P0-3: 配置页 JSON null 不误报分支覆盖、TypeError: Failed to fetch 转中文恢复提示、部署模式转中文、引用表防单字竖排
    expect(drawer).toContain("rawDbScope === 'shared' || rawDbScope === 'per-branch'");
    expect(humanizeDbProbeError(new TypeError('Failed to fetch'))).toContain('数据库实测连接超时或网络中断');
    expect(effectiveCfg).toContain("express: '极速版'");
    expect(refsPanel).toContain('min-w-[40rem]');
    expect(refsPanel).toContain('whitespace-nowrap');

    // P1-4: 停机分支合并单条诊断横幅，且停机总览不重复渲染两套 6 服务已停止列表
    expect(drawer).toContain('data-testid="drawer-stop-diagnosis-bar"');
    const stoppedOverviewHtml = renderToStaticMarkup(
      createElement(OverviewPanel, {
        services: [
          { profileId: 'admin', containerName: 'cds-stop-admin', status: 'stopped' },
          { profileId: 'api', containerName: 'cds-stop-api', status: 'stopped' },
        ],
        running: false,
        lifecycle: 'stopped',
        branchName: 'feat/stopped',
        commitSha: null,
        entries: [],
        deployments: [],
        metricSeries: {},
        metricsReady: true,
        replicaSummary: '单副本',
        infraSummary: null,
        now: Date.now(),
        windowMinutes: 30,
        onRefreshMetrics: () => {},
      }),
    );
    expect(stoppedOverviewHtml).not.toContain('data-testid="kpi-services-strip"');
    expect(stoppedOverviewHtml).toContain('cds-stop-admin');

    // P1-5 & P1-6: 架构图节点点击联动维护栏、容器日志 3s 自动跟随与公共后缀剥离、稳态已完成部署自动折叠大日志框
    expect(archStage).toContain('props.onSelectService?.(next)');
    expect(drawer).toContain('data-testid="toggle-log-live-tail"');
    expect(formatCompactServicePillLabel('design-opendesign-prd-agent', 'prd-agent', [
      'admin-prd-agent',
      'api-prd-agent',
      'design-opendesign-prd-agent',
    ])).toBe('design-opendesign');
    expect(formatCompactServicePillLabel('api', 'default', ['api', 'web'])).toBe('api');

    const now = 1_000_000;
    const steadyDeployHtml = renderToStaticMarkup(
      createElement(ActiveDeployment, {
        deployment: {
          key: 'dep-steady',
          branchId: 'main',
          branchName: 'main',
          kind: 'deploy',
          status: 'success',
          startedAt: now - 300_000,
          finishedAt: now - 180_000,
          commitSha: '97666400c9abcdef',
          message: '部署成功',
        },
        now,
        onOpenLogs: () => {},
        onCopyDiagnosis: () => {},
      }),
    );
    expect(steadyDeployHtml).toContain('展开容器日志');
    expect(steadyDeployHtml).not.toContain('还没有容器日志');
  });

  it('主从单列导览轨专项：当前查看强选中态、跨列重排视口跟随、撤回抽屉保留选中定位与搜索栏下沉至左侧列表顶部', () => {
    const listPage = stripComments(read('pages/BranchListPage.tsx'));
    const drawer = stripComments(read('components/BranchDetailDrawer.tsx'));
    const surfaceCard = stripComments(read('components/layout/SurfaceCard.tsx'));
    const searchDropdown = stripComments(read('components/branch/BranchSearchDropdown.tsx'));
    const styles = read('index.css');

    // 1. 展开抽屉（masterRailOpen）时顶栏让出搜索框，改为停靠在左侧竖排分支列表顶部（sticky top-0）
    expect(listPage).toContain("center={masterRailOpen ? undefined : renderBranchSearchBox('topbar')}");
    expect(listPage).toContain('data-testid="master-rail-search-dock"');
    expect(listPage).toContain("renderBranchSearchBox('rail')");
    expect(listPage).toContain('data-testid="rail-remote-dropdown-toggle"');
    expect(listPage).toContain('effectiveGridFilterQuery');
    expect(listPage).toContain('const activeSearchValue = isRail ? gridFilterQuery : manualBranchName');
    expect(listPage).toContain('if (!sortedBranchIdsRef.current.has(closingId))');
    expect(listPage).toContain('const withdrewDrawer = wasRailOpen && !masterRailOpen && !detailDrawerBranchId');
    expect(listPage).toContain('const canCreateFromRail =');
    expect(surfaceCard).toContain('cardRect.bottom <= mainRect.top || cardRect.top >= mainRect.bottom');
    expect(searchDropdown).toContain('data-keep-drawer-open=""');
    expect(drawer).toContain('.cds-topbar, [data-cds-anchored-popover]');

    // 2. 选中态清晰区分且不残留双高亮：当前抽屉分支展示「当前查看」徽标与双主题激活底色，停机卡被选中时不暗淡
    expect(listPage).toContain('data-testid="branch-active-viewing-badge"');
    expect(listPage).toContain('当前查看');
    expect(listPage).toContain('cds-card-drawer-active');
    expect(listPage).toContain('!activeInDrawer && !highlighted');
    expect(styles).toContain('.cds-card-drawer-active');
    expect(styles).toContain('[data-theme="light"] .cds-card-drawer-active');

    // 3. 撤回（关闭右侧详情抽屉）时保留刚查看分支的选中高亮、触发脉冲反馈并按重排后网格坐标还原焦点与视口
    expect(listPage).toContain('const closeBranchDetail = useCallback');
    expect(listPage).toContain('setHighlightedBranchId(closingId)');
    expect(listPage).toContain('setHighlightPulseBranchId(closingId)');
    expect(listPage).toContain('onClose={closeBranchDetail}');
    expect(surfaceCard).toContain('id ? () => findSurfaceCard(id) : null');
    expect(surfaceCard).toContain('cardRect.bottom <= mainRect.top || cardRect.top >= mainRect.bottom');

    // 4. 视口内可见卡片（<=6 张）的空间归位过渡、卡片原位微光悬停与精修选中态：
    //    全局保留离屏卡片 content-visibility: auto，仅对视口内最多 6 张可见卡挂接空间过渡名，配合抽屉 1:1 阻尼侧滑、
    //    零位移悬停微光层、精修当前查看胶囊与左侧主题栏保活
    const surfaceMotion = stripComments(read('lib/surfaceMotion.ts'));
    expect(listPage).not.toContain('transition-[padding]');
    expect(listPage).not.toContain('hover:-translate-y-0.5');
    expect(listPage).toContain('className="cds-master-rail-search-dock"');
    expect(listPage).toContain('initialBranch={');
    expect(listPage).toContain('rounded-full border border-primary/25');
    // 分支卡片空闲时没有横切线，阶段条只在有进度来源时出现。
    const footer = listPage.slice(listPage.indexOf('const BranchCard = memo(')).match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
    expect(footer).toMatch(/<footer\s+className=[^>]*\bborder-t-0\b/);
    expect(footer).not.toMatch(/<span\b[^>]*\bh-px\b[^>]*var\(--hairline\)/);
    expect(listPage).not.toContain('bg-[hsl(var(--hairline))/0.68]');
    expect(footer).not.toMatch(/\{\s*!phaseBarSource\s*\?/);
    expect(footer).toMatch(/\{phaseBarSource\s*\?\s*\(\s*<div\s+className=\{`cds-phase-bar\b/);
    expect(listPage).toContain('deleteConfirmTriggerRef.current?.click()');
    expect(listPage).toContain('focus-visible:opacity-100');
    expect(drawer).toContain('const branch = liveBranch ?? seededBranch');
    expect(drawer).toContain('.cds-rail-footer, .cds-rail-action-entry');
    expect(surfaceCard).toContain('const VISIBLE_RAIL_SLOTS = 6');
    expect(surfaceCard).toContain('createViewportCardGlide');
    expect(surfaceCard).toContain('targetInViewportCenter');
    expect(surfaceCard).toContain('applyPairs(true)');
    expect(surfaceMotion).toContain('cds-detail-motion');
    expect(surfaceMotion).not.toContain('translate3d(11rem, 0px, 0px)');
    expect(surfaceMotion).toContain('const start = cardWindow(card,');
    expect(surfaceMotion).toContain('reverse ? frames.reverse() : frames');
    expect(surfaceMotion).toContain("detail ? 'cds-detail' : 'cds-content'");
    expect(surfaceMotion).toContain('reverse ? SURFACE_MOTION.cardExit : SURFACE_MOTION.cardEnter');
    expect(styles).toContain('.cds-branch-card::before');
    expect(styles).toContain('.cds-card-selected:not(.cds-card-selected-flash)');
    expect(styles).toContain('cds-card-selected-flash 720ms cubic-bezier(0.16, 1, 0.3, 1) forwards');
    expect(styles).toContain('.cds-topbar .cds-topbar-center');
    expect(styles).toContain('.cds-master-rail-search-dock');
    expect(styles).not.toContain('cds-detail-motion .cds-cv-auto');
    expect(styles).toContain('view-transition-group(rail-search-dock)');
    expect(styles).toContain('view-transition-group(rail-card-0)');
    expect(styles).toContain('view-transition-group(rail-card-5)');
    expect(styles).not.toContain('view-transition-group(rail-card-6)');
  });
});
