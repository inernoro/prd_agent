import { describe, expect, it } from 'vitest';
import {
  memberDirectUrl,
  type DraftAction,
  type DraftStepEx,
  type PanelInfraInfo,
  type ServiceGraphView,
} from '../../web/src/components/branch/ReplicaSetPanel';
import {
  computeFocusRelation,
  isProjectGroupDraftAction,
  parseTopology,
  resolvePendingWeight,
} from '../../web/src/components/branch/RuntimeArchitectureStage';

describe('分支运行分流与隔离操作台拓扑解析（树状主站 + 分组网格版）', () => {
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

  it('将主域名树、单服务独立子域网格、内网服务与已引用存储精确分离并记录使用方', () => {
    const topo = parseTopology(profileIds, graph, infra, 'https://feat-branch.preview.example.test');
    expect(topo.entryHost).toBe('feat-branch.preview.example.test');
    expect(topo.stackedSites.map((g) => g.id)).toEqual(['main']);
    expect(topo.subsiteServices.map((s) => s.id)).toEqual(['llmgw-web', 'design-open']);
    expect(topo.workerServices).toEqual([]);
    expect(topo.internalServices).toEqual(['doc-worker', 'llmgw-serving']);
    expect(topo.internalServiceItems.map((s) => s.id)).toEqual(['doc-worker', 'llmgw-serving']);
    expect(topo.referencedInfra.map((i) => i.id)).toEqual(['mongodb', 'redis']);
    expect(topo.unreferencedInfra.map((i) => i.id)).toEqual(['redis-pr1716', 'redis-notify-tmp', 'redis-accept-iso']);
    expect(topo.infraUsedBy.get('mongodb')).toEqual(['api']);
    expect(topo.infraUsedBy.get('redis')).toEqual(['api', 'doc-worker']);
    expect(topo.mainDbId).toBe('mongodb');
    expect(Array.from(topo.isolatableDbIds)).toEqual(['mongodb']);
    expect(topo.isoMirrorInfra.map((i) => i.id)).toEqual(['mongodb']);
  });

  it('13 容器多子域与多 Worker 大项目（IMP 形态）：单卡子域合框且 JOB 角色自动聚拢、全量服务唯一落位', () => {
    const impProfiles = [
      'imp-admin',
      'imp-api',
      'imp-open-platform-api',
      'imp-vendor-api',
      'imp-vendor',
      'imp-open-platform',
      'cloudbridge-web',
      'imp-scan-runtime',
      'imp-worker-generation',
      'imp-worker-code-return',
      'imp-worker-product-batch',
      'imp-worker-common',
      'cloudbridge-api',
    ];
    const impGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:imp-admin', rawId: 'imp-admin', name: 'imp-admin', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:imp-api', rawId: 'imp-api', name: 'imp-api', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:imp-open-platform-api', rawId: 'imp-open-platform-api', name: 'imp-open-platform-api', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:imp-vendor-api', rawId: 'imp-vendor-api', name: 'imp-vendor-api', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:imp-vendor', rawId: 'imp-vendor', name: 'imp-vendor', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:imp-open-platform', rawId: 'imp-open-platform', name: 'imp-open-platform', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:cloudbridge-web', rawId: 'cloudbridge-web', name: 'cloudbridge-web', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:imp-scan-runtime', rawId: 'imp-scan-runtime', name: 'imp-scan-runtime', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:imp-worker-generation', rawId: 'imp-worker-generation', name: 'imp-worker-generation', kind: 'service', role: 'worker', roleSource: 'name' },
        { id: 'service:imp-worker-code-return', rawId: 'imp-worker-code-return', name: 'imp-worker-code-return', kind: 'service', role: 'worker', roleSource: 'name' },
        { id: 'service:imp-worker-product-batch', rawId: 'imp-worker-product-batch', name: 'imp-worker-product-batch', kind: 'service', role: 'worker', roleSource: 'name' },
        { id: 'service:imp-worker-common', rawId: 'imp-worker-common', name: 'imp-worker-common', kind: 'service', role: 'worker', roleSource: 'name' },
        { id: 'service:cloudbridge-api', rawId: 'cloudbridge-api', name: 'cloudbridge-api', kind: 'service', role: 'api', roleSource: 'declared' },
      ],
      edges: [],
      layers: [impProfiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'imp-admin',
          shellSource: 'declared',
          members: [
            { id: 'imp-api', prefixes: ['/api/'] },
            { id: 'imp-open-platform-api', prefixes: ['/api/open/'] },
            { id: 'imp-vendor-api', prefixes: ['/api/portal/'] },
            { id: 'imp-vendor', prefixes: ['/vendor/'] },
          ],
          conflicts: [],
        },
        ...['open-platform', 'cloudbridge', 'scan-runtime', 'worker-generation', 'worker-code-return', 'worker-product-batch', 'worker-common'].map((sub) => {
          const shellId = sub === 'cloudbridge' ? 'cloudbridge-web' : `imp-${sub}`;
          return {
            id: `sub:${sub}`,
            kind: 'subdomain' as const,
            subdomain: sub,
            shellId,
            shellSource: 'declared' as const,
            members: [],
            conflicts: [],
          };
        }),
      ],
    };

    const topo = parseTopology(impProfiles, impGraph, infra, 'https://main-mdimp.miduo.org');
    expect(topo.stackedSites).toHaveLength(1);
    expect(topo.stackedSites[0].shell).toBe('imp-admin');
    expect(topo.stackedSites[0].members).toHaveLength(4);
    expect(topo.subsiteServices.map((s) => s.id)).toEqual(['imp-open-platform', 'cloudbridge-web', 'imp-scan-runtime']);
    expect(topo.workerServices.map((s) => s.id)).toEqual([
      'imp-worker-generation',
      'imp-worker-code-return',
      'imp-worker-product-batch',
      'imp-worker-common',
    ]);
    expect(topo.workerServices[0].routeLabel).toBe('子域 worker-generation');
    expect(topo.internalServiceItems.map((s) => s.id)).toEqual(['cloudbridge-api']);

    const placedAll = [
      ...topo.stackedSites.flatMap((g) => [...(g.shell ? [g.shell] : []), ...g.members.map((m) => m.id)]),
      ...topo.subsiteServices.map((s) => s.id),
      ...topo.workerServices.map((s) => s.id),
      ...topo.internalServiceItems.map((s) => s.id),
    ];
    expect(placedAll).toHaveLength(impProfiles.length);
    expect(new Set(placedAll).size).toBe(impProfiles.length);
  });

  it('未引用的前置数据库与多组前置缓存不会抢占主库定位，隔离草稿镜像精确锁定真实引用的数据库', () => {
    const mixedInfra: PanelInfraInfo[] = [
      { id: 'legacy-postgres', name: '历史遗留 PG', dockerImage: 'postgres:16', status: 'running' },
      { id: 'redis-session', name: '会话缓存', dockerImage: 'redis:7.2', status: 'running' },
      { id: 'redis-queue', name: '队列缓存', dockerImage: 'redis:7.2', status: 'running' },
      { id: 'branch-mongodb', name: '分支业务主库', dockerImage: 'mongo:8.0', status: 'running' },
    ];
    const mixedGraph: ServiceGraphView = {
      ...graph,
      edges: [
        { from: 'service:api', to: 'infra:redis-session', envKeys: ['REDIS_SESSION_URL'], dependsOn: true },
        { from: 'service:doc-worker', to: 'infra:redis-queue', envKeys: ['REDIS_QUEUE_URL'], dependsOn: true },
        { from: 'service:api', to: 'infra:branch-mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
      ],
    };
    const topo = parseTopology(profileIds, mixedGraph, mixedInfra);
    expect(topo.mainDbId).toBe('branch-mongodb');
    expect(Array.from(topo.isolatableDbIds)).toEqual(['branch-mongodb']);
    expect(topo.isoMirrorInfra.map((i) => i.id)).toEqual(['branch-mongodb']);
    expect(topo.unreferencedInfra.map((i) => i.id)).toEqual(['legacy-postgres']);
  });

  it('仅引用 Redis 缓存而未引用任何数据库的分支不会将未引用数据库误标为主库', () => {
    const cacheOnlyGraph: ServiceGraphView = {
      ...graph,
      edges: [{ from: 'service:doc-worker', to: 'infra:redis', envKeys: ['REDIS_URL'], dependsOn: true }],
    };
    const topo = parseTopology(profileIds, cacheOnlyGraph, infra);
    expect(topo.mainDbId).toBeNull();
    expect(topo.isolatableDbIds.size).toBe(0);
    expect(topo.referencedInfra.map((i) => i.id)).toEqual(['redis']);
    expect(topo.unreferencedInfra.some((i) => i.id === 'mongodb')).toBe(true);
  });

  it('无显式 infraEdges 的分支不虚构已引用主库，保留在 unreferencedInfra 供项目共享兜底如实展示', () => {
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
    expect(topo.referencedInfra).toEqual([]);
    expect(topo.mainDbId).toBeNull();
    expect(topo.isoMirrorInfra).toEqual([]);
  });

  it('点击任意节点时 neighborsOf 与 computeFocusRelation 精确区分入口网关下游、服务上下游及存储调用方', () => {
    const topo = parseTopology(profileIds, graph, infra, 'https://feat-branch.preview.example.test');
    const apiNeighbors = topo.neighborsOf('api');
    expect(apiNeighbors.has('entry')).toBe(true);
    expect(apiNeighbors.has('admin')).toBe(true);
    expect(apiNeighbors.has('llmgw-serving')).toBe(true);
    expect(apiNeighbors.has('infra:mongodb')).toBe(true);
    expect(apiNeighbors.has('infra:redis')).toBe(true);
    expect(apiNeighbors.has('infra:redis-pr1716')).toBe(false);

    // 聚焦入口网关时，所有挂载站点壳与前缀成员均为下游，内网服务与存储置暗
    expect(computeFocusRelation(topo, 'entry', 'entry')).toBe('self');
    expect(computeFocusRelation(topo, 'entry', 'admin')).toBe('downstream');
    expect(computeFocusRelation(topo, 'entry', 'api')).toBe('downstream');
    expect(computeFocusRelation(topo, 'entry', 'llmgw-web')).toBe('downstream');
    expect(computeFocusRelation(topo, 'entry', 'design-open')).toBe('downstream');
    expect(computeFocusRelation(topo, 'entry', 'llmgw-serving')).toBe('dim');
    expect(computeFocusRelation(topo, 'entry', 'infra:mongodb')).toBe('dim');

    // 聚焦 api 时，入口与壳为上游，内部服务与引用存储为下游
    expect(computeFocusRelation(topo, 'api', 'api')).toBe('self');
    expect(computeFocusRelation(topo, 'api', 'entry')).toBe('upstream');
    expect(computeFocusRelation(topo, 'api', 'admin')).toBe('upstream');
    expect(computeFocusRelation(topo, 'api', 'llmgw-serving')).toBe('downstream');
    expect(computeFocusRelation(topo, 'api', 'infra:mongodb')).toBe('downstream');

    // 聚焦存储时，引用该存储的服务为上游调用方
    expect(computeFocusRelation(topo, 'infra:mongodb', 'infra:mongodb')).toBe('self');
    expect(computeFocusRelation(topo, 'infra:mongodb', 'api')).toBe('upstream');
    expect(computeFocusRelation(topo, 'infra:mongodb', 'admin')).toBe('dim');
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
