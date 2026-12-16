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
import { OverviewPanel } from '../../web/src/components/branch/OverviewPanel.js';
import { classifyServiceLogLine, ServiceLogsPanel } from '../../web/src/components/BranchDetailDrawer.js';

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
        issueSeed: { token: 1, enabled: true },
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
});
