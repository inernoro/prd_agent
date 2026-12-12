import { describe, expect, it } from 'vitest';
import {
  memberDirectUrl,
  type DraftAction,
  type DraftStepEx,
  type PanelInfraInfo,
  type ServiceGraphView,
} from '../../web/src/components/branch/ReplicaSetPanel';
import {
  isProjectGroupDraftAction,
  parseTopology,
  resolvePendingWeight,
} from '../../web/src/components/branch/RuntimeArchitectureStage';

describe('分支运行架构拓扑解析与引用聚焦（DSN-40C9BC57 V1）', () => {
  const profileIds = ['admin', 'api', 'design-open', 'doc-worker', 'llmgw-serving', 'llmgw-web'];

  const graph: ServiceGraphView = {
    nodes: [
      { id: 'service:admin', rawId: 'admin', name: 'admin', kind: 'service', role: 'web', roleSource: 'declared' },
      { id: 'service:api', rawId: 'api', name: 'api', kind: 'service', role: 'api', roleSource: 'declared' },
      { id: 'service:design-open', rawId: 'design-open', name: 'design-open', kind: 'service', role: 'api', roleSource: 'route' },
      { id: 'service:llmgw-web', rawId: 'llmgw-web', name: 'llmgw-web', kind: 'service', role: 'web', roleSource: 'declared' },
      { id: 'service:llmgw-serving', rawId: 'llmgw-serving', name: 'llmgw-serving', kind: 'service', role: 'api', roleSource: 'declared' },
      { id: 'service:doc-worker', rawId: 'doc-worker', name: 'doc-worker', kind: 'service', role: 'worker', roleSource: 'declared' },
    ],
    edges: [
      { from: 'service:api', to: 'service:llmgw-serving', envKeys: ['LLMGW_INTERNAL_URL'], dependsOn: false },
      { from: 'service:llmgw-web', to: 'service:llmgw-serving', envKeys: ['LLMGW_SERVING_URL'], dependsOn: false },
      { from: 'service:api', to: 'infra:mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
      { from: 'service:api', to: 'infra:redis', envKeys: ['REDIS_URL'], dependsOn: true },
      { from: 'service:doc-worker', to: 'infra:redis', envKeys: ['REDIS_URL'], dependsOn: true },
    ],
    layers: [profileIds],
    sites: [
      {
        id: 'main',
        kind: 'main',
        shellId: 'admin',
        shellSource: 'declared',
        members: [{ id: 'api', prefixes: ['/api/'] }],
        conflicts: [],
      },
      {
        id: 'sub:llmgw',
        kind: 'subdomain',
        subdomain: 'llmgw',
        shellId: 'llmgw-web',
        shellSource: 'declared',
        members: [],
        conflicts: [],
      },
      {
        id: 'sub:design-open',
        kind: 'subdomain',
        subdomain: 'design-open',
        shellId: 'design-open',
        shellSource: 'declared',
        members: [],
        conflicts: [],
      },
    ],
  };

  const infra: PanelInfraInfo[] = [
    { id: 'mongodb', name: 'MongoDB 8', dockerImage: 'mongo:8.0', status: 'running' },
    { id: 'redis', name: 'Redis 7', dockerImage: 'redis:7.2-alpine', status: 'running' },
    { id: 'redis-pr1716', name: 'PR1716 临时缓存', dockerImage: 'redis:7.2-alpine', status: 'running' },
    { id: 'redis-notify-tmp', name: '通知任务临时 Redis', dockerImage: 'redis:7.2-alpine', status: 'running' },
    { id: 'redis-accept-iso', name: '页面验收临时缓存', dockerImage: 'redis:7.2-alpine', status: 'running' },
  ];

  it('将本分支有连线引用的存储与未引用的项目共享临时实例精确分离', () => {
    const topo = parseTopology(profileIds, graph, infra, 'https://feat-branch.preview.example.test');
    expect(topo.entryHost).toBe('feat-branch.preview.example.test');
    expect(topo.siteGroups.map((g) => g.id)).toEqual(['main', 'sub:llmgw', 'sub:design-open']);
    expect(topo.internalServices).toEqual(['doc-worker', 'llmgw-serving']);
    expect(topo.referencedInfra.map((i) => i.id)).toEqual(['mongodb', 'redis']);
    expect(topo.unreferencedInfra.map((i) => i.id)).toEqual(['redis-pr1716', 'redis-notify-tmp', 'redis-accept-iso']);
    expect(topo.mainDbId).toBe('mongodb');
  });

  it('单站点分支下的独调内网服务保留在 internalServices 中，不被静默丢弃', () => {
    const singleSiteProfiles = ['admin', 'api', 'sidecar'];
    const singleSiteGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:admin', rawId: 'admin', name: 'admin', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:api', rawId: 'api', name: 'api', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:sidecar', rawId: 'sidecar', name: 'sidecar', kind: 'service', role: 'api', roleSource: 'declared' },
      ],
      edges: [{ from: 'service:api', to: 'service:sidecar', envKeys: ['SIDECAR_URL'], dependsOn: true }],
      layers: [singleSiteProfiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'admin',
          shellSource: 'declared',
          members: [{ id: 'api', prefixes: ['/api/'] }],
          conflicts: [],
        },
      ],
    };
    const topo = parseTopology(singleSiteProfiles, singleSiteGraph, infra);
    expect(topo.internalServices).toEqual(['sidecar']);
    expect(topo.svcEdges).toEqual([{ from: 'api', to: 'sidecar', envKeys: ['SIDECAR_URL'], dependsOn: true }]);
  });

  it('点击任意节点时 neighborsOf 精确返回上下游关联集合（含入口、前缀、服务间调用与基础设施）', () => {
    const topo = parseTopology(profileIds, graph, infra, 'https://feat-branch.preview.example.test');
    const apiNeighbors = topo.neighborsOf('api');
    expect(apiNeighbors.has('entry')).toBe(true);
    expect(apiNeighbors.has('admin')).toBe(true);
    expect(apiNeighbors.has('llmgw-serving')).toBe(true);
    expect(apiNeighbors.has('infra:mongodb')).toBe(true);
    expect(apiNeighbors.has('infra:redis')).toBe(true);
    expect(apiNeighbors.has('infra:redis-pr1716')).toBe(false);
  });

  it('resolvePendingWeight 叠加最新未保存权重草稿，isProjectGroupDraftAction 区分单容器与整组草稿', () => {
    const draftSteps: DraftStepEx[] = [
      { actionKey: 'a1', kind: 'set-weight', profileId: 'api', params: { memberId: 'res-1', weight: 30 } },
      { actionKey: 'a2', kind: 'set-weight', profileId: 'api', params: { memberId: 'res-1', weight: 80 } },
    ];
    expect(resolvePendingWeight(draftSteps, 'api', 'res-1', 50)).toEqual({ weight: 80, pending: true });
    expect(resolvePendingWeight(draftSteps, 'api', 'primary', 100)).toEqual({ weight: 100, pending: false });

    const singleAdd: DraftAction = {
      key: 'a3',
      label: 'api 新增副本',
      steps: [{ kind: 'add-replica', profileId: 'api' }],
    };
    const groupAdd: DraftAction = {
      key: 'a4',
      label: '整组副本',
      steps: [{ kind: 'add-replica', profileId: 'api', params: { projectGroupId: 'grp-1' } }],
    };
    expect(isProjectGroupDraftAction(singleAdd)).toBe(false);
    expect(isProjectGroupDraftAction(groupAdd)).toBe(true);
  });

  it('memberDirectUrl 支持常规子域拼接并在超 63 字节 DNS 标签上限时回落为 __rs 查询参数', () => {
    expect(memberDirectUrl('https://feat.preview.example.test', 'api', 'res-1')).toBe(
      'https://feat-api-res-1.preview.example.test/',
    );
    const veryLongUrl = `https://${'a'.repeat(56)}.preview.example.test`;
    expect(memberDirectUrl(veryLongUrl, 'llmgw-serving', 'res-1')).toBe(
      `https://${'a'.repeat(56)}.preview.example.test/?__rs=llmgw-serving%3Ares-1`,
    );
  });
});
