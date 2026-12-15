import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { drawerTabs } from '../../web/src/components/branch/drawerTabs.js';
import { isSameCommitSha } from '../../web/src/components/branch/BranchCommitsLedger.js';
import { OverviewPanel } from '../../web/src/components/branch/OverviewPanel.js';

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
});
