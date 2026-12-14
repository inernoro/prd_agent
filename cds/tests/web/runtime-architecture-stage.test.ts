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
  computeMinimapPanOffset,
  computeNextWheelScale,
  isProjectGroupDraftAction,
  layoutDirectedArchitecture,
  mapMinimapClickToCanvas,
  parseTopology,
  resolvePendingWeight,
  type DirectedArchitectureLayout,
  type LayoutRect,
} from '../../web/src/components/branch/RuntimeArchitectureStage';

function rectsOverlap(a: LayoutRect, b: LayoutRect, pad = 1): boolean {
  return !(
    a.right <= b.x + pad ||
    b.right <= a.x + pad ||
    a.bottom <= b.y + pad ||
    b.bottom <= a.y + pad
  );
}

/** 几何守卫（判据 G6 + G7）：任何轴对齐总线线段绝不能穿过非端点卡片内部或任何集群/数据底座标题栏文字区，且线上零遮挡悬浮胶囊 */
function assertNoCardOverlapsAndNoBusCrossings(layout: DirectedArchitectureLayout): void {
  expect(layout.pills, '线上不挂悬浮胶囊，避免遮挡箭头或产生穿字横线').toEqual([]);

  const namedBoxes: Array<{ key: string; rect: LayoutRect }> = [
    { key: 'entry', rect: layout.entryBox },
    ...layout.clusterFrames.map((cf) => ({ key: `hdr:${cf.id}`, rect: cf.headerRect })),
    ...Array.from(layout.serviceCards.values()).map((sc) => ({ key: sc.pid, rect: sc.rect })),
    ...layout.clusterFrames
      .filter((cf) => cf.collapsed && cf.collapsedRect)
      .map((cf) => ({ key: `collapsed:${cf.id}`, rect: cf.collapsedRect! })),
    { key: 'hdr:data-left', rect: layout.dataFrame.leftHeaderRect },
    { key: 'hdr:data-iso', rect: layout.dataFrame.isoHeaderRect },
    ...layout.dataFrame.storeCards.map((sc) => ({ key: `infra:${sc.item.id}`, rect: sc.rect })),
    { key: 'iso-zone', rect: layout.dataFrame.isoZoneRect },
  ];

  // 1. 任意两张节点卡不得互相重叠
  for (let i = 0; i < namedBoxes.length; i += 1) {
    for (let j = i + 1; j < namedBoxes.length; j += 1) {
      expect(
        rectsOverlap(namedBoxes[i].rect, namedBoxes[j].rect),
        `卡片重叠：${namedBoxes[i].key} 与 ${namedBoxes[j].key}`,
      ).toBe(false);
    }
  }

  // 2. 任意有向总线线段不得穿越无关节点卡的内部（向内缩 2 单位排除合法边界端口接触）
  const margin = 2;
  for (const bus of layout.buses) {
    for (const seg of bus.segments) {
      const minX = Math.min(seg.x1, seg.x2);
      const maxX = Math.max(seg.x1, seg.x2);
      const minY = Math.min(seg.y1, seg.y2);
      const maxY = Math.max(seg.y1, seg.y2);

      for (const box of namedBoxes) {
        if (seg.endpoints.includes(box.key)) continue;
        const ix0 = box.rect.x + margin;
        const ix1 = box.rect.right - margin;
        const iy0 = box.rect.y + margin;
        const iy1 = box.rect.bottom - margin;

        const crosses = maxX > ix0 && minX < ix1 && maxY > iy0 && minY < iy1;
        expect(
          crosses,
          `总线 ${bus.key} 线段 (${seg.x1},${seg.y1})->(${seg.x2},${seg.y2}) 穿过了卡片 ${box.key} [${box.rect.x},${box.rect.y},${box.rect.right},${box.rect.bottom}]`,
        ).toBe(false);
      }
    }
  }
}

describe('分支全景有向架构画布（子系统归拢 + 局部压缩 + 正交总线收敛）', () => {
  const mapProfiles = ['admin', 'api', 'design-opendesign', 'llmgw', 'llmgw-serve', 'llmgw-web'];

  const mapGraph: ServiceGraphView = {
    nodes: [
      { id: 'service:admin', rawId: 'admin', name: 'admin', kind: 'service', role: 'web', roleSource: 'declared' },
      { id: 'service:api', rawId: 'api', name: 'api', kind: 'service', role: 'api', roleSource: 'declared' },
      { id: 'service:design-opendesign', rawId: 'design-opendesign', name: 'design-opendesign', kind: 'service', role: 'api', roleSource: 'declared' },
      { id: 'service:llmgw-web', rawId: 'llmgw-web', name: 'llmgw-web', kind: 'service', role: 'web', roleSource: 'declared' },
      { id: 'service:llmgw', rawId: 'llmgw', name: 'llmgw', kind: 'service', role: 'api', roleSource: 'declared' },
      { id: 'service:llmgw-serve', rawId: 'llmgw-serve', name: 'llmgw-serve', kind: 'service', role: 'api', roleSource: 'declared' },
    ],
    edges: [
      { from: 'service:api', to: 'service:design-opendesign', envKeys: ['DESIGN_URL'], dependsOn: false },
      { from: 'service:llmgw-web', to: 'service:llmgw', envKeys: [], dependsOn: true },
      { from: 'service:api', to: 'service:llmgw-serve', envKeys: ['LLMGW_SERVE_URL'], dependsOn: false },
      { from: 'service:llmgw', to: 'service:llmgw-serve', envKeys: ['LLMGW_SERVE_URL'], dependsOn: false },
      { from: 'service:api', to: 'infra:mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
      { from: 'service:llmgw', to: 'infra:mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
      { from: 'service:api', to: 'infra:redis', envKeys: ['REDIS_URL'], dependsOn: true },
    ],
    layers: [mapProfiles],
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
    ],
  };

  const infra: PanelInfraInfo[] = [
    { id: 'mongodb', name: 'MongoDB 8', dockerImage: 'mongo:8.0', status: 'running' },
    { id: 'redis', name: 'Redis 7', dockerImage: 'redis:7.2-alpine', status: 'running' },
    { id: 'redis-pr1716', name: 'PR1716 临时缓存', dockerImage: 'redis:7.2-alpine', status: 'running' },
    { id: 'redis-notify-tmp', name: '通知任务临时 Redis', dockerImage: 'redis:7.2-alpine', status: 'running' },
  ];

  it('按独占调用链将专属内网服务自动归入所属业务站点整体，跨站共用服务独立归入公共内网层，且零穿卡零重叠', () => {
    const topo = parseTopology(mapProfiles, mapGraph, infra, 'https://main-prd-agent.example.com');
    // 主站归拢：admin + api + 独占调用的 design-opendesign
    const mainSite = topo.stackedSites.find((s) => s.id === 'main')!;
    expect(mainSite.shell).toBe('admin');
    expect(mainSite.members.map((m) => m.id)).toEqual(['api']);
    expect(mainSite.attached.map((a) => a.id)).toEqual(['design-opendesign']);

    // 子域归拢：llmgw-web + 独占调用的 llmgw 自动聚合成完整子站集群，不再被拆散
    const gwSite = topo.stackedSites.find((s) => s.id === 'sub:llmgw')!;
    expect(gwSite.shell).toBe('llmgw-web');
    expect(gwSite.attached.map((a) => a.id)).toEqual(['llmgw']);

    // 被主站与 llmgw 共同调用的 llmgw-serve 留在公共内网服务层
    expect(topo.internalServiceItems.map((i) => i.id)).toEqual(['llmgw-serve']);

    const layout = layoutDirectedArchitecture(topo, {
      cardExtraRowsOf: (pid) => (pid === 'api' ? 2 : 0),
      hasIsoFlow: true,
      isoPreview: true,
      entries: [
        { name: 'PRD Agent', url: 'https://main-prd-agent.example.com' },
        { name: 'LLM Gateway', url: 'https://llmgw-main-prd-agent.example.com' },
      ],
      previewUrl: 'https://main-prd-agent.example.com',
    });

    // 入口直达按钮精准挂到各自所属的业务整体框上
    expect(layout.clusterFrames.find((f) => f.id === 'site:main')?.entryLink?.name).toBe('PRD Agent');
    expect(layout.clusterFrames.find((f) => f.id === 'site:sub:llmgw')?.entryLink?.name).toBe('LLM Gateway');

    assertNoCardOverlapsAndNoBusCrossings(layout);

    // 窄分屏模式（availWidthUnits < 820，对应 1000x760 抽屉）：自动切换单列集群纵排与上下数据区，同样零穿卡零重叠
    const narrowLayout = layoutDirectedArchitecture(topo, {
      availWidthUnits: 660,
      hasIsoFlow: true,
      isoPreview: true,
    });
    expect(narrowLayout.width).toBeLessThanOrEqual(660);
    assertNoCardOverlapsAndNoBusCrossings(narrowLayout);
  });

  it('13 容器 + 7 子域 + 4 Worker 大项目（IMP 形态）：全量服务唯一落位、支持集群局部压缩且展开/压缩双态均零穿卡', () => {
    const impProfiles = [
      'imp-admin',
      'imp-api',
      'imp-open-platform-api',
      'imp-vendor-api',
      'imp-vendor',
      'imp-open-platform',
      'cloudbridge-web',
      'imp-scan-runtime-api',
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
        { id: 'service:imp-scan-runtime-api', rawId: 'imp-scan-runtime-api', name: 'imp-scan-runtime-api', kind: 'service', role: 'api', roleSource: 'declared' },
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
            { id: 'imp-open-platform-api', prefixes: ['/api/open-platform/'] },
            { id: 'imp-vendor-api', prefixes: ['/api/portal/'] },
            { id: 'imp-vendor', prefixes: ['/vendor/'] },
          ],
          conflicts: [],
        },
        ...['open-platform', 'cloudbridge', 'scan-runtime', 'worker-generation', 'worker-code-return', 'worker-product-batch', 'worker-common'].map((sub) => {
          const shellId =
            sub === 'cloudbridge'
              ? 'cloudbridge-web'
              : sub === 'scan-runtime'
                ? 'imp-scan-runtime-api'
                : `imp-${sub}`;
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

    const impInfra: PanelInfraInfo[] = [
      { id: 'redis-mdimp', name: 'redis-mdimp', dockerImage: 'redis:7', status: 'running' },
      { id: 'mysql-mdimp', name: 'mysql-mdimp', dockerImage: 'mysql:8', status: 'running' },
    ];

    const topo = parseTopology(impProfiles, impGraph, impInfra, 'https://main-mdimp.example.com');
    const placedAll = topo.clusters.flatMap((c) => c.allServiceIds);
    expect(placedAll).toHaveLength(impProfiles.length);
    expect(new Set(placedAll).size).toBe(impProfiles.length);

    // 展开全貌态：采用借鉴 Kiali / Datadog 的均衡宽列从左到右四泳道布局，消除纵向 5 层高塔与前两列瘦柱，总画布高度 <= 780 且四列宽度全部 >= 274
    const fullLayout = layoutDirectedArchitecture(topo, { hasIsoFlow: false });
    expect(fullLayout.width).toBeGreaterThan(fullLayout.height * 1.6);
    expect(fullLayout.width).toBeLessThanOrEqual(1384);
    expect(fullLayout.height).toBeLessThanOrEqual(840);
    expect(fullLayout.entryBox.w).toBeGreaterThanOrEqual(274);
    expect(fullLayout.clusterFrames.find((f) => f.id === 'site:main')!.rect.w).toBeGreaterThanOrEqual(284);
    expect(fullLayout.clusterFrames.find((f) => f.id === 'backend:site:main')!.rect.w).toBeGreaterThanOrEqual(292);
    expect(fullLayout.dataFrame.rect.w).toBeGreaterThanOrEqual(284);
    expect(fullLayout.serviceCards.get('imp-worker-product-batch')!.rect.w).toBeGreaterThanOrEqual(284);
    expect(fullLayout.dataFrame.projectSharedFallback).toBe(true);
    expect(fullLayout.dataFrame.storeCards).toHaveLength(2);
    assertNoCardOverlapsAndNoBusCrossings(fullLayout);

    // 局部压缩态：收起后台 Worker 集群、独立子域组与主站后端子框后，画布高度进一步收敛，跨泳道前缀分流线保持连通且零穿卡
    const compactLayout = layoutDirectedArchitecture(topo, {
      collapsedClusters: new Set(['cluster:workers', 'cluster:subsites', 'backend:site:main']),
      hasIsoFlow: true,
    });
    expect(compactLayout.height).toBeLessThan(fullLayout.height);
    expect(compactLayout.buses.some((b) => b.key === 'pfx-imp-admin-backend:site:main')).toBe(true);
    assertNoCardOverlapsAndNoBusCrossings(compactLayout);
  });

  it('未引用的前置数据库与多组前置缓存不会抢占主库定位，仅引用 Redis 时不误标主库', () => {
    const mixedInfra: PanelInfraInfo[] = [
      { id: 'legacy-postgres', name: '历史遗留 PG', dockerImage: 'postgres:16', status: 'running' },
      { id: 'redis-session', name: '会话缓存', dockerImage: 'redis:7.2', status: 'running' },
      { id: 'branch-mongodb', name: '分支业务主库', dockerImage: 'mongo:8.0', status: 'running' },
    ];
    const mixedGraph: ServiceGraphView = {
      ...mapGraph,
      edges: [
        { from: 'service:api', to: 'infra:redis-session', envKeys: ['REDIS_URL'], dependsOn: true },
        { from: 'service:api', to: 'infra:branch-mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
      ],
    };
    const topo = parseTopology(mapProfiles, mixedGraph, mixedInfra);
    expect(topo.mainDbId).toBe('branch-mongodb');
    expect(Array.from(topo.isolatableDbIds)).toEqual(['branch-mongodb']);
    expect(topo.unreferencedInfra.map((i) => i.id)).toEqual(['legacy-postgres']);

    const cacheOnlyGraph: ServiceGraphView = {
      ...mapGraph,
      edges: [{ from: 'service:api', to: 'infra:redis-session', envKeys: ['REDIS_URL'], dependsOn: true }],
    };
    const cacheTopo = parseTopology(mapProfiles, cacheOnlyGraph, mixedInfra);
    expect(cacheTopo.mainDbId).toBeNull();
    expect(cacheTopo.isolatableDbIds.size).toBe(0);
  });

  it('computeFocusRelation 精确区分入口网关下游、服务上下游及存储调用方', () => {
    const topo = parseTopology(mapProfiles, mapGraph, infra, 'https://main-prd-agent.example.com');
    expect(computeFocusRelation(topo, 'entry', 'entry')).toBe('self');
    expect(computeFocusRelation(topo, 'entry', 'admin')).toBe('downstream');
    expect(computeFocusRelation(topo, 'entry', 'api')).toBe('downstream');
    expect(computeFocusRelation(topo, 'entry', 'llmgw-web')).toBe('downstream');
    expect(computeFocusRelation(topo, 'entry', 'llmgw-serve')).toBe('dim');

    expect(computeFocusRelation(topo, 'api', 'admin')).toBe('upstream');
    expect(computeFocusRelation(topo, 'api', 'design-opendesign')).toBe('downstream');
    expect(computeFocusRelation(topo, 'api', 'llmgw-serve')).toBe('downstream');
    expect(computeFocusRelation(topo, 'api', 'infra:mongodb')).toBe('downstream');

    expect(computeFocusRelation(topo, 'infra:mongodb', 'api')).toBe('upstream');
    expect(computeFocusRelation(topo, 'infra:mongodb', 'admin')).toBe('dim');
  });

  it('computeNextWheelScale 单调缩放与 mapMinimapClickToCanvas 等比留白坐标映射精确无漂移', () => {
    // 当大拓扑 fitScale 低于 0.75（如 0.62）时，缩小手势绝不会反向跳大到 0.75
    const zoomedOut = computeNextWheelScale(0.62, 0.62, 100);
    expect(zoomedOut).toBeLessThanOrEqual(0.62);
    expect(zoomedOut).toBeGreaterThanOrEqual(0.52);

    const zoomedIn = computeNextWheelScale(0.62, 0.62, -100);
    expect(zoomedIn).toBe(0.7);

    // 纵向高画布（600x1200）落入横向宽缩略图（160x80）：缩放比 80/1200 = 1/15，绘制宽 40，左右各 60 留白
    const ptCenter = mapMinimapClickToCanvas(80, 40, 160, 80, 600, 1200);
    expect(Math.round(ptCenter.x)).toBe(300);
    expect(Math.round(ptCenter.y)).toBe(600);
    const ptLeftPad = mapMinimapClickToCanvas(10, 40, 160, 80, 600, 1200);
    expect(ptLeftPad.x).toBe(0);

    // 1600 高画布在 600 高视口（可见中线 300，顶偏移 8，根字号 16，100% 缩放）下点击 y=1500 节点，平移后该节点精确落在视口中线 300
    const pan = computeMinimapPanOffset({
      ptX: 300,
      ptY: 1500,
      canvasW: 600,
      visibleCenterY: 300,
      stageTopOffsetPx: 8,
      rootRemPx: 16,
      effectiveScale: 1,
    });
    expect(pan.x).toBe(0);
    expect(8 + pan.y + 1500).toBe(300);
  });

  it('覆盖站点独占环路归拢、同框网格互调、同行高副本卡绕行、末排高低集群跨调、上行回跳与多行引用存储零穿卡', () => {
    const complexProfiles = [
      'admin',
      'api',
      'api-b',
      'cycle-a',
      'cycle-b',
      'sub-a',
      'sub-b',
      'shared-1',
      'shared-2',
      'worker-1',
      'worker-2',
    ];
    const complexGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:admin', rawId: 'admin', name: 'admin', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:api', rawId: 'api', name: 'api', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:api-b', rawId: 'api-b', name: 'api-b', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:cycle-a', rawId: 'cycle-a', name: 'cycle-a', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:cycle-b', rawId: 'cycle-b', name: 'cycle-b', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:sub-a', rawId: 'sub-a', name: 'sub-a', kind: 'service', role: 'web', roleSource: 'declared', subdomain: 'suba' },
        { id: 'service:sub-b', rawId: 'sub-b', name: 'sub-b', kind: 'service', role: 'web', roleSource: 'declared', subdomain: 'subb' },
        { id: 'service:shared-1', rawId: 'shared-1', name: 'shared-1', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:shared-2', rawId: 'shared-2', name: 'shared-2', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:worker-1', rawId: 'worker-1', name: 'worker-1', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'service:worker-2', rawId: 'worker-2', name: 'worker-2', kind: 'service', role: 'worker', roleSource: 'declared' },
      ],
      edges: [
        // 站点独占环路：api -> cycle-a <-> cycle-b
        { from: 'service:api', to: 'service:cycle-a', envKeys: ['CYCLE_A'], dependsOn: false },
        { from: 'service:cycle-a', to: 'service:cycle-b', envKeys: ['CYCLE_B'], dependsOn: false },
        { from: 'service:cycle-b', to: 'service:cycle-a', envKeys: ['CYCLE_A_BACK'], dependsOn: false },
        // 主站同排成员互调（且 api-b 拥有 3 行高副本）
        { from: 'service:api', to: 'service:api-b', envKeys: ['PEER_API'], dependsOn: false },
        // 跨站点共用内网服务 + 网格集群内部互调 + 从底层上行回跳首排主站
        { from: 'service:api', to: 'service:shared-1', envKeys: ['SHARED_URL'], dependsOn: false },
        { from: 'service:sub-a', to: 'service:shared-1', envKeys: ['SHARED_URL'], dependsOn: false },
        { from: 'service:shared-1', to: 'service:shared-2', envKeys: ['S2_URL'], dependsOn: false },
        { from: 'service:worker-1', to: 'service:api', envKeys: ['CALLBACK_API'], dependsOn: false },
        // 引用 4 个存储（跨 2 行排布）
        { from: 'service:api', to: 'infra:db-1', envKeys: ['DB1'], dependsOn: true },
        { from: 'service:api', to: 'infra:db-2', envKeys: ['DB2'], dependsOn: true },
        { from: 'service:api', to: 'infra:redis-1', envKeys: ['R1'], dependsOn: true },
        { from: 'service:shared-1', to: 'infra:redis-2', envKeys: ['R2'], dependsOn: true },
      ],
      layers: [complexProfiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'admin',
          shellSource: 'declared',
          members: [
            { id: 'api', prefixes: ['/api/'] },
            { id: 'api-b', prefixes: ['/api-b/'] },
          ],
          conflicts: [],
        },
        {
          id: 'sub:suba',
          kind: 'subdomain',
          subdomain: 'suba',
          shellId: 'sub-a',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
        {
          id: 'sub:subb',
          kind: 'subdomain',
          subdomain: 'subb',
          shellId: 'sub-b',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
      ],
    };
    const fourStores: PanelInfraInfo[] = [
      { id: 'db-1', name: 'Mongo 主库', dockerImage: 'mongo:8', status: 'running' },
      { id: 'db-2', name: 'Postgres 分析库', dockerImage: 'postgres:16', status: 'running' },
      { id: 'redis-1', name: 'Redis 会话', dockerImage: 'redis:7', status: 'running' },
      { id: 'redis-2', name: 'Redis 队列', dockerImage: 'redis:7', status: 'running' },
    ];

    const topo = parseTopology(complexProfiles, complexGraph, fourStores, 'https://main.example.test');
    const mainSite = topo.stackedSites.find((s) => s.id === 'main')!;
    // 环路独占服务 cycle-a 与 cycle-b 均成功归拢进主站
    expect(mainSite.attached.map((a) => a.id)).toEqual(['cycle-a', 'cycle-b']);

    const layout = layoutDirectedArchitecture(topo, {
      // 让同排右侧 api-b 变高（测试侧出线不穿高邻卡）、让末排右侧内网框比左侧 Worker 框更高（测试末排跨调不穿高邻框）
      cardExtraRowsOf: (pid) => (pid === 'api-b' ? 3 : pid === 'shared-2' ? 4 : 0),
      hasIsoFlow: true,
      entries: [
        { name: '主站', url: 'https://main.example.test' },
        { name: '子站 A', url: 'https://suba.main.example.test' },
        { name: '子站 B', url: 'https://subb.main.example.test' },
        { name: '额外入口 1', url: 'https://extra1.example.test' },
        { name: '额外入口 2', url: 'https://extra2.example.test' },
        { name: '额外入口 3', url: 'https://extra3.example.test' },
      ],
      previewUrl: 'https://main.example.test',
    });

    // 独立子域站点组服务卡各自精准认领对应的子域入口链接（长子域优先，不抢短前缀链接、不撑爆集群框标题栏）
    expect(layout.serviceCards.get('sub-a')?.entryLink?.name).toBe('子站 A');
    expect(layout.serviceCards.get('sub-b')?.entryLink?.name).toBe('子站 B');
    expect(layout.gwEntries.map((e) => e.name)).toEqual(['额外入口 1', '额外入口 2', '额外入口 3']);

    // 网格内互调、同排互调、环路回边与底部极简中轴数据底座/隔离宽箭头主干均完整生成且覆盖全量引用存储
    const busKeys = new Set(layout.buses.map((b) => b.key));
    expect(busKeys.has('same-cluster-call-shared-1->shared-2')).toBe(true);
    expect(busKeys.has('same-cluster-call-api->api-b')).toBe(true);
    expect(busKeys.has('same-cluster-call-cycle-b->cycle-a')).toBe(true);
    expect(busKeys.has('cross-call-worker-1->api')).toBe(true);
    expect(busKeys.has('data-inlet-shared')).toBe(true);
    expect(busKeys.has('iso-split-trunk')).toBe(true);
    const sharedInlet = layout.buses.find((b) => b.key === 'data-inlet-shared')!;
    expect(sharedInlet.touchNodes).toEqual(
      expect.arrayContaining(['infra:db-1', 'infra:db-2', 'infra:redis-1', 'infra:redis-2']),
    );

    // 全部复杂调用线与多行存储总线严格满足 G6 + G7 零穿卡、零穿标题文字、零重叠
    assertNoCardOverlapsAndNoBusCrossings(layout);
  });

  it('覆盖多行专属挂载调用链（a->b->c->d 跨两排）、无根孤立环路防误吞并及连字符短前缀子域防错抢链接', () => {
    const chainProfiles = ['shell', 'api', 'att-a', 'att-b', 'att-c', 'att-d', 'orphan-1', 'orphan-2', 'shared-x', 'sub-short', 'sub-long'];
    const chainGraph: ServiceGraphView = {
      nodes: chainProfiles.map((id) => ({
        id: `service:${id}`,
        rawId: id,
        name: id,
        kind: 'service' as const,
        role: id.startsWith('sub-') || id === 'shell' ? ('web' as const) : ('api' as const),
        roleSource: 'declared',
        subdomain: id === 'sub-short' ? 'work' : id === 'sub-long' ? 'work-batch' : undefined,
      })),
      edges: [
        // 4 个专属内网服务跨 2 排链式调用：shell -> api -> att-a -> att-b -> att-c -> att-d
        { from: 'service:api', to: 'service:att-a', envKeys: ['A'], dependsOn: false },
        { from: 'service:att-a', to: 'service:att-b', envKeys: ['B'], dependsOn: false },
        { from: 'service:att-b', to: 'service:att-c', envKeys: ['C'], dependsOn: false },
        { from: 'service:att-c', to: 'service:att-d', envKeys: ['D'], dependsOn: false },
        // 无外部根的孤立环路 orphan-1 <-> orphan-2 同时调用 shared-x，且 api 也调用 shared-x：shared-x 不得被主站误吞并
        { from: 'service:orphan-1', to: 'service:orphan-2', envKeys: ['O2'], dependsOn: false },
        { from: 'service:orphan-2', to: 'service:orphan-1', envKeys: ['O1'], dependsOn: false },
        { from: 'service:orphan-1', to: 'service:shared-x', envKeys: ['SX'], dependsOn: false },
        { from: 'service:api', to: 'service:shared-x', envKeys: ['SX'], dependsOn: false },
      ],
      layers: [chainProfiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'shell',
          shellSource: 'declared',
          members: [{ id: 'api', prefixes: ['/api/'] }],
          conflicts: [],
        },
        {
          id: 'sub:work',
          kind: 'subdomain',
          subdomain: 'work',
          shellId: 'sub-short',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
        {
          id: 'sub:work-batch',
          kind: 'subdomain',
          subdomain: 'work-batch',
          shellId: 'sub-long',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
      ],
    };

    const topo = parseTopology(chainProfiles, chainGraph, [], 'https://feat-1.example.com');
    const mainSite = topo.stackedSites.find((s) => s.id === 'main')!;
    expect(mainSite.attached.map((a) => a.id)).toEqual(['att-a', 'att-b', 'att-c', 'att-d']);
    // shared-x 因同时被无根孤立环路调用，保留在公共内网服务而非被主站吞并
    expect(topo.internalServiceItems.map((x) => x.id)).toContain('shared-x');

    const layout = layoutDirectedArchitecture(topo, {
      entries: [
        { name: '主站入口', url: 'https://feat-1.example.com' },
        { name: '批处理子站', url: 'https://work-batch-feat-1.example.com' },
        { name: '工作台子站', url: 'https://work-feat-1.example.com' },
      ],
      previewUrl: 'https://feat-1.example.com',
    });

    // 连字符短前缀 work 不会错抢 work-batch 的入口链接
    expect(layout.serviceCards.get('sub-long')?.entryLink?.name).toBe('批处理子站');
    expect(layout.serviceCards.get('sub-short')?.entryLink?.name).toBe('工作台子站');

    // 4 个跨排挂载服务链式调用全部满足 G6 零穿卡零重叠
    assertNoCardOverlapsAndNoBusCrossings(layout);
  });

  it('单端折叠跨集群调用保留展开端独立服务连线并聚合 touchNodes，折叠独立子域组时入口链接自动回退至 GW', () => {
    const profiles = [
      'admin',
      'api',
      'api-b',
      'sub-1',
      'sub-2',
      'sub-3',
      'sub-4',
      'sub-5',
      'sub-6',
      'shared-1',
      'shared-2',
      'shared-3',
    ];
    const graph: ServiceGraphView = {
      nodes: profiles.map((id) => ({
        id: `service:${id}`,
        rawId: id,
        name: id,
        kind: 'service' as const,
        role: id.startsWith('sub-') || id === 'admin' ? ('web' as const) : ('api' as const),
        roleSource: 'declared',
        subdomain: id.startsWith('sub-') ? id : undefined,
      })),
      edges: [
        // 展开主站内两个可见服务 api、api-b 分别调用已折叠公共内网集群中的多个服务
        { from: 'service:api', to: 'service:shared-1', envKeys: ['S1_URL'], dependsOn: false },
        { from: 'service:api', to: 'service:shared-2', envKeys: ['S2_URL'], dependsOn: false },
        { from: 'service:api-b', to: 'service:shared-2', envKeys: ['S2_URL'], dependsOn: false },
        { from: 'service:api-b', to: 'service:shared-3', envKeys: ['S3_URL'], dependsOn: false },
        // 同时 sub-1 调用这些公共内网服务，使它们保持在 cluster:internal
        { from: 'service:sub-1', to: 'service:shared-1', envKeys: ['S1_URL'], dependsOn: false },
        { from: 'service:sub-1', to: 'service:shared-2', envKeys: ['S2_URL'], dependsOn: false },
        { from: 'service:sub-1', to: 'service:shared-3', envKeys: ['S3_URL'], dependsOn: false },
      ],
      layers: [profiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'admin',
          shellSource: 'declared',
          members: [
            { id: 'api', prefixes: ['/api/'] },
            { id: 'api-b', prefixes: ['/api-b/'] },
          ],
          conflicts: [],
        },
        ...[1, 2, 3, 4, 5, 6].map((n) => ({
          id: `sub:sub-${n}`,
          kind: 'subdomain' as const,
          subdomain: `sub-${n}`,
          shellId: `sub-${n}`,
          shellSource: 'declared' as const,
          members: [],
          conflicts: [],
        })),
      ],
    };

    const entries = [
      { name: '主站', url: 'https://main-demo.example.com' },
      ...[1, 2, 3, 4, 5, 6].map((n) => ({
        name: `子站 ${n}`,
        url: `https://sub-${n}-main-demo.example.com`,
      })),
    ];

    const topo = parseTopology(profiles, graph, [], 'https://main-demo.example.com');
    const layout = layoutDirectedArchitecture(topo, {
      collapsedClusters: new Set(['cluster:internal', 'cluster:subsites']),
      entries,
      previewUrl: 'https://main-demo.example.com',
    });

    // 1. 展开主站的 api 与 api-b 各自保留独立的跨集群调用总线，且 touchNodes 聚合了各自调用的全部折叠目标
    const apiBus = layout.buses.find((b) => b.key === 'cross-call-api->cluster:internal');
    const apiBBus = layout.buses.find((b) => b.key === 'cross-call-api-b->cluster:internal');
    expect(apiBus).toBeDefined();
    expect(apiBBus).toBeDefined();
    expect(apiBus?.touchNodes).toEqual(['api', 'shared-1', 'shared-2']);
    expect(apiBBus?.touchNodes).toEqual(['api-b', 'shared-2', 'shared-3']);

    // 2. 折叠 cluster:subsites 时，6 个独立子域入口链接全部回退展示在顶部 GW 卡片上，无一丢失
    expect(layout.gwEntries.map((e) => e.name)).toEqual([
      '子站 1',
      '子站 2',
      '子站 3',
      '子站 4',
      '子站 5',
      '子站 6',
    ]);

    // 3. 即使在窄分屏 (availWidthUnits: 620) + 6 个回退入口按钮下，GW 框动态增高且严格满足 G6 零穿卡零重叠
    assertNoCardOverlapsAndNoBusCrossings(layout);
    const narrowCollapsedLayout = layoutDirectedArchitecture(topo, {
      availWidthUnits: 620,
      collapsedClusters: new Set(['cluster:internal', 'cluster:subsites']),
      entries,
      previewUrl: 'https://main-demo.example.com',
    });
    expect(narrowCollapsedLayout.gwEntries).toHaveLength(6);
    assertNoCardOverlapsAndNoBusCrossings(narrowCollapsedLayout);

    // 4. 存在短前缀展开复合子站（sub）且折叠独立子域组含长连字符子域（sub-1..sub-6，自定义前缀域名走 prefix fallback）时，短前缀子站绝不错抢折叠长子域链接
    const prefixFallbackProfiles = [...profiles, 'sub-portal-web', 'sub-portal-api'];
    const prefixFallbackGraph: ServiceGraphView = {
      ...graph,
      nodes: [
        ...graph.nodes,
        { id: 'service:sub-portal-web', rawId: 'sub-portal-web', name: 'sub-portal-web', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:sub-portal-api', rawId: 'sub-portal-api', name: 'sub-portal-api', kind: 'service', role: 'api', roleSource: 'declared' },
      ],
      layers: [prefixFallbackProfiles],
      sites: [
        ...graph.sites!,
        {
          id: 'sub:sub',
          kind: 'subdomain',
          subdomain: 'sub',
          shellId: 'sub-portal-web',
          shellSource: 'declared',
          members: [{ id: 'sub-portal-api', prefixes: ['/api/'] }],
          conflicts: [],
        },
      ],
    };
    const fallbackTopo = parseTopology(prefixFallbackProfiles, prefixFallbackGraph, [], 'https://main-demo.example.com');
    const fallbackLayout = layoutDirectedArchitecture(fallbackTopo, {
      collapsedClusters: new Set(['cluster:subsites']),
      // 自定义别名域名不命中 baseHost 精确后缀，触发 h.startsWith('sub-') 前缀回退且短子站 sub 自身暂未配置入口链接
      entries: [
        { name: '主站', url: 'https://main-demo.example.com' },
        { name: '长子域 1', url: 'https://sub-1-alias.custom.org' },
      ],
      previewUrl: 'https://main-demo.example.com',
    });
    expect(fallbackLayout.clusterFrames.find((f) => f.id === 'site:sub:sub')?.entryLink).toBeUndefined();
    expect(fallbackLayout.gwEntries.map((e) => e.name)).toEqual(['长子域 1']);

    // 5. 当主域名为 main-demo.example.com、短子站 sub 拥有精确入口 sub-main-demo.example.com，即使存在名为 sub-main 的折叠长子域走前缀回退，也绝不抢走短子站的精确入口
    const exactVsPrefixProfiles = [...prefixFallbackProfiles, 'sub-main'];
    const exactVsPrefixGraph: ServiceGraphView = {
      ...prefixFallbackGraph,
      nodes: [
        ...prefixFallbackGraph.nodes,
        {
          id: 'service:sub-main',
          rawId: 'sub-main',
          name: 'sub-main',
          kind: 'service',
          role: 'web',
          roleSource: 'declared',
          subdomain: 'sub-main',
        },
      ],
      layers: [exactVsPrefixProfiles],
      sites: [
        ...prefixFallbackGraph.sites!,
        {
          id: 'sub:sub-main',
          kind: 'subdomain',
          subdomain: 'sub-main',
          shellId: 'sub-main',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
      ],
    };
    const exactVsPrefixTopo = parseTopology(
      exactVsPrefixProfiles,
      exactVsPrefixGraph,
      [],
      'https://main-demo.example.com',
    );
    const exactVsPrefixLayout = layoutDirectedArchitecture(exactVsPrefixTopo, {
      collapsedClusters: new Set(['cluster:subsites']),
      entries: [
        { name: '主站', url: 'https://main-demo.example.com' },
        { name: '短子站精确入口', url: 'https://sub-main-demo.example.com' },
        { name: '折叠长子域别名', url: 'https://sub-main-alias.custom.org' },
      ],
      previewUrl: 'https://main-demo.example.com',
    });
    expect(exactVsPrefixLayout.clusterFrames.find((f) => f.id === 'site:sub:sub')?.entryLink?.name).toBe(
      '短子站精确入口',
    );
    expect(exactVsPrefixLayout.gwEntries.map((e) => e.name)).toEqual(['折叠长子域别名']);
  });

  it('覆盖多行超长服务名/存储名/网关域名折行高度预留、同行跨框调用实线、仅上排访问存储馈线及窄屏纵向隔离落点', () => {
    const longId = 'ultra-long-enterprise-microservice-orchestrator-gateway-engine-v2';
    const profiles = ['admin', longId, 'att-only', 'sub-peer', 'worker-a', 'worker-b'];
    const graph: ServiceGraphView = {
      nodes: [
        { id: 'service:admin', rawId: 'admin', name: 'admin', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: `service:${longId}`, rawId: longId, name: longId, kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:att-only', rawId: 'att-only', name: 'att-only', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:sub-peer', rawId: 'sub-peer', name: 'sub-peer', kind: 'service', role: 'web', roleSource: 'declared', subdomain: 'peer' },
        { id: 'service:worker-a', rawId: 'worker-a', name: 'worker-a', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'service:worker-b', rawId: 'worker-b', name: 'worker-b', kind: 'service', role: 'worker', roleSource: 'declared' },
      ],
      edges: [
        // longId 下方有独占挂载服务 att-only，且同时发起跨框同行调用（-> sub-peer）并单独访问数据库（底层 worker 不访问数据库）
        { from: `service:${longId}`, to: 'service:att-only', envKeys: ['ATT'], dependsOn: false },
        { from: `service:${longId}`, to: 'service:sub-peer', envKeys: ['PEER_URL'], dependsOn: false },
        { from: 'service:worker-a', to: `service:${longId}`, envKeys: ['CB_URL'], dependsOn: false },
        { from: `service:${longId}`, to: 'infra:long-db', envKeys: ['MONGODB_URI'], dependsOn: true },
        { from: `service:${longId}`, to: 'infra:long-pg', envKeys: ['PG_URI'], dependsOn: true },
      ],
      layers: [profiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'admin',
          shellSource: 'declared',
          members: [{ id: longId, prefixes: ['/api/v2/enterprise/orchestrator/'] }],
          conflicts: [],
        },
        {
          id: 'sub:peer',
          kind: 'subdomain',
          subdomain: 'peer',
          shellId: 'sub-peer',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
      ],
    };
    const longStores: PanelInfraInfo[] = [
      {
        id: 'long-db',
        name: '超大企业级多租户核心交易文档数据库主实例集群 MongoDB 8.0 Enterprise',
        dockerImage: 'mongo:8.0',
        status: 'running',
      },
      {
        id: 'long-pg',
        name: '超大企业级跨区域订单审计关系型数据库集群 PostgreSQL 16 HA',
        dockerImage: 'postgres:16',
        status: 'running',
      },
    ];

    const normalHostTopo = parseTopology(
      profiles,
      graph,
      longStores,
      'https://main-enterprise.preview.example.com',
    );
    const topo = parseTopology(
      profiles,
      graph,
      longStores,
      'https://very-long-feature-branch-enterprise-preview-gateway-20261214.preview.example.com',
    );
    const fourUnclaimedEntries = [
      { name: '额外公开业务入口名称测试0', url: 'https://e0.example.com' },
      { name: '额外公开业务入口名称测试1', url: 'https://e1.example.com' },
      { name: '额外公开业务入口名称测试2', url: 'https://e2.example.com' },
      { name: '额外公开业务入口名称测试3', url: 'https://e3.example.com' },
    ];

    // 1a. 宽屏四泳道网关（宽 274..308）将未认领入口按钮纵向贴合排布在主机名下方；中屏纵向栈模式（availWidthUnits: 780）保持横排（stackGwEntriesBelow=false）
    const laneGwLayout = layoutDirectedArchitecture(normalHostTopo, {
      hasIsoFlow: true,
      entries: fourUnclaimedEntries,
    });
    expect(laneGwLayout.entryBox.w).toBeGreaterThanOrEqual(274);
    expect(laneGwLayout.entryBox.w).toBeLessThanOrEqual(308);
    expect(laneGwLayout.stackGwEntriesBelow).toBe(true);
    expect(laneGwLayout.entryBox.h).toBeGreaterThanOrEqual(58 + 4 * 26);
    assertNoCardOverlapsAndNoBusCrossings(laneGwLayout);

    const shortHostTopo = parseTopology(
      profiles,
      graph,
      longStores,
      'https://demo.example.com',
    );
    const sideBySideGwLayout = layoutDirectedArchitecture(shortHostTopo, {
      availWidthUnits: 780,
      hasIsoFlow: true,
      entries: fourUnclaimedEntries,
    });
    expect(sideBySideGwLayout.stackGwEntriesBelow).toBe(false);
    expect(sideBySideGwLayout.entryBox.h).toBeGreaterThanOrEqual(58 + 3 * 28);
    assertNoCardOverlapsAndNoBusCrossings(sideBySideGwLayout);

    // 14u 字号下 35 字符域名 + 4 个长入口在 780u 窄栈模式超出 720u 横排预算，自动折为上下堆叠防挤压
    const mediumStackedGwLayout = layoutDirectedArchitecture(normalHostTopo, {
      availWidthUnits: 780,
      hasIsoFlow: true,
      entries: fourUnclaimedEntries,
    });
    expect(mediumStackedGwLayout.stackGwEntriesBelow).toBe(true);
    assertNoCardOverlapsAndNoBusCrossings(mediumStackedGwLayout);

    // 1b. 80 字符超长网关域名 + 4 个未认领长入口自动撑高网关；跨泳道调用（Lane 3 -> Lane 2）为实线且直接经泳道间净空水平衔接对端
    const wideLayout = layoutDirectedArchitecture(topo, {
      hasIsoFlow: true,
      entries: fourUnclaimedEntries,
    });
    expect(wideLayout.stackGwEntriesBelow).toBe(true);
    const peerCall = wideLayout.buses.find((b) => b.key === `cross-call-${longId}->sub-peer`)!;
    expect(peerCall).toBeDefined();
    expect(peerCall.dashed).toBe(false);
    const longCardRect = wideLayout.serviceCards.get(longId)!.rect;
    const subPeerCardRect = wideLayout.serviceCards.get('sub-peer')!.rect;
    const pfxIntoLong = wideLayout.buses.find((b) => b.key === `pfx-admin-${longId}`)!;
    expect(peerCall.segments[0].x1).toBe(longCardRect.x);
    expect(peerCall.segments[0].y1).toBeGreaterThan(longCardRect.y + 8);
    expect(peerCall.segments[0].y1).toBeLessThan(longCardRect.bottom - 8);
    // 同一左边框的入线箭头与出线起点自动垂直错位，零端口重叠
    expect(peerCall.segments[0].y1).not.toBe(pfxIntoLong.segments[pfxIntoLong.segments.length - 1].y2);
    const peerLastSeg = peerCall.segments[peerCall.segments.length - 1];
    expect(peerLastSeg.y1).toBe(peerLastSeg.y2);
    expect(peerLastSeg.x2).toBe(subPeerCardRect.right + 2);

    const upwardCallback = wideLayout.buses.find((b) => b.key === `cross-call-worker-a->${longId}`)!;
    expect(upwardCallback.dashed).toBe(true);

    // 仅上排主站访问数据库（底层 Worker 集群未访问数据库）：主站依然拥有完整的 data-feeder-site:main 馈线
    expect(wideLayout.buses.some((b) => b.key === 'data-feeder-site:main')).toBe(true);
    assertNoCardOverlapsAndNoBusCrossings(wideLayout);

    // 2. 窄分屏（availWidthUnits: 580）：长服务名折 3+ 行、长存储名折行、长网关域名折行均按完整折行数预留高度，且纵向隔离总线准确落向隔离区标题正上方
    const narrowLayout = layoutDirectedArchitecture(topo, {
      availWidthUnits: 580,
      hasIsoFlow: true,
    });
    expect(narrowLayout.serviceCards.get(longId)!.rect.h).toBeGreaterThanOrEqual(54 + 32);
    expect(narrowLayout.dataFrame.storeCards[0].rect.h).toBeGreaterThan(78);
    expect(narrowLayout.entryBox.h).toBeGreaterThan(54);
    const isoBus = narrowLayout.buses.find((b) => b.key === 'iso-split-trunk')!;
    const lastIsoSeg = isoBus.segments[isoBus.segments.length - 1];
    expect(lastIsoSeg.x2).toBe(narrowLayout.dataFrame.isoZoneRect.cx);
    expect(lastIsoSeg.y2).toBe(narrowLayout.dataFrame.isoHeaderRect.y - 2);
    assertNoCardOverlapsAndNoBusCrossings(narrowLayout);

    // 3. 多副本胶囊（x3 + 三按钮操作区）与双长名称数据库在横排窄隔离区（availWidthUnits: 860, stackDataVertical=false, isoW~284）下的草稿镜像折行增高
    const replicaAndIsoPreviewLayout = layoutDirectedArchitecture(topo, {
      availWidthUnits: 860,
      cardExtraRowsOf: (id) => (id === longId ? 3 : 0),
      hasIsoFlow: true,
      isoPreview: true,
    });
    const baseWithoutReplica = layoutDirectedArchitecture(topo, {
      availWidthUnits: 860,
      hasIsoFlow: true,
    });
    // 带 x3 胶囊与 3 个操作按钮时，卡片高度必须大于等于无副本基础高 + 3 行副本高（3*29）且计入折行
    expect(replicaAndIsoPreviewLayout.serviceCards.get(longId)!.rect.h).toBeGreaterThanOrEqual(
      baseWithoutReplica.serviceCards.get(longId)!.rect.h + 3 * 29,
    );
    // 两台超长名称数据库在 isoPreview 模式下纵向镜像，isoZoneRect 高度必须覆盖两张折行卡片之和（> 190）
    expect(replicaAndIsoPreviewLayout.dataFrame.isoZoneRect.h).toBeGreaterThan(190);
    assertNoCardOverlapsAndNoBusCrossings(replicaAndIsoPreviewLayout);

    // 4. 单个 70 汉字超长未认领入口按钮：自动切换为网关全宽堆叠（stackGwEntriesBelow=true）并按按钮内部折行数撑高 entryBox
    const hugeEntryName = '企业级全链路多租户统一身份认证与跨境供应链协同管理门户公开预览验证专用超长业务入口名称测试七十字符上限验证锚点';
    const hugePillLayout = layoutDirectedArchitecture(normalHostTopo, {
      availWidthUnits: 580,
      entries: [{ name: hugeEntryName, url: 'https://huge-entry.example.com' }],
    });
    expect(hugePillLayout.stackGwEntriesBelow).toBe(true);
    expect(hugePillLayout.entryBox.w).toBeLessThanOrEqual(hugePillLayout.width - 48);
    expect(hugePillLayout.entryBox.h).toBeGreaterThan(54 + 24 + 12);
    assertNoCardOverlapsAndNoBusCrossings(hugePillLayout);
  });

  it('resolvePendingWeight、isProjectGroupDraftAction 与 memberDirectUrl 保持行为契约', () => {
    const draftSteps: DraftStepEx[] = [
      { actionKey: 'a1', kind: 'set-weight', profileId: 'api', params: { memberId: 'res-1', weight: 25 } },
      { actionKey: 'a2', kind: 'set-weight', profileId: 'api', params: { memberId: 'res-1', weight: 75 } },
    ];
    expect(resolvePendingWeight(draftSteps, 'api', 'res-1', 50)).toEqual({ weight: 75, pending: true });

    const groupAdd: DraftAction = {
      key: 'a4',
      label: '整组副本',
      steps: [{ kind: 'add-replica', profileId: 'api', params: { projectGroupId: 'grp-1' } }],
    };
    expect(isProjectGroupDraftAction(groupAdd)).toBe(true);
    expect(memberDirectUrl('https://feat.preview.example.test', 'api', 'res-1')).toBe(
      'https://feat-api-res-1.preview.example.test/',
    );
  });

  it('均衡四泳道从左到右流向（MAP 真实 6 服务拓扑）：同框上下一步直连、跨泳道端口排序零撞车、三组后端直驱数据底座零绕行', () => {
    const liveMapGraph: ServiceGraphView = {
      ...mapGraph,
      edges: [
        { from: 'service:admin', to: 'service:llmgw-serve', envKeys: ['LLMGW_SERVE_URL'], dependsOn: false },
        { from: 'service:api', to: 'service:llmgw-serve', envKeys: ['LLMGW_SERVE_URL'], dependsOn: false },
        { from: 'service:llmgw-web', to: 'service:llmgw', envKeys: [], dependsOn: true },
        { from: 'service:llmgw-web', to: 'service:llmgw-serve', envKeys: ['LLMGW_SERVE_URL'], dependsOn: false },
        { from: 'service:llmgw', to: 'service:llmgw-serve', envKeys: ['LLMGW_SERVE_URL'], dependsOn: false },
        { from: 'service:design-opendesign', to: 'service:llmgw-serve', envKeys: ['LLMGW_SERVE_URL'], dependsOn: false },
        { from: 'service:api', to: 'infra:mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
        { from: 'service:llmgw', to: 'infra:mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
        { from: 'service:llmgw-serve', to: 'infra:mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
        { from: 'service:api', to: 'infra:redis', envKeys: ['REDIS_URL'], dependsOn: true },
      ],
    };
    const liveTopo = parseTopology(mapProfiles, liveMapGraph, infra, 'https://main-demo.example.com');
    const liveLayout = layoutDirectedArchitecture(liveTopo, {
      availWidthUnits: 1020,
      previewUrl: 'https://main-demo.example.com',
      entries: [
        { name: 'PRD Agent', url: 'https://main-demo.example.com' },
        { name: 'LLM Gateway', url: 'https://llmgw-demo.example.com' },
      ],
    });

    // 0) 四泳道列宽均衡饱满：网关 >= 274，第 2 泳道 >= 284，第 3 泳道 >= 292，第 4 泳道 >= 284
    expect(liveLayout.entryBox.w).toBeGreaterThanOrEqual(274);
    expect(liveLayout.clusterFrames.find((f) => f.id === 'site:main')!.rect.w).toBeGreaterThanOrEqual(284);
    expect(liveLayout.clusterFrames.find((f) => f.id === 'backend:site:main')!.rect.w).toBeGreaterThanOrEqual(292);
    expect(liveLayout.dataFrame.rect.w).toBeGreaterThanOrEqual(284);

    // 1) 公共内网服务框内上下相邻卡片（design-opendesign -> llmgw-serve）：单段 18u 垂直一步直连
    const intraPeer = liveLayout.buses.find((b) => b.key === 'same-cluster-call-design-opendesign->llmgw-serve')!;
    expect(intraPeer).toBeDefined();
    expect(intraPeer.segments).toHaveLength(1);
    expect(intraPeer.segments[0].x1).toBe(intraPeer.segments[0].x2);
    expect(intraPeer.segments[0].y1).toBe(liveLayout.serviceCards.get('design-opendesign')!.rect.bottom);
    expect(intraPeer.segments[0].y2).toBe(liveLayout.serviceCards.get('llmgw-serve')!.rect.y - 2);

    // 2) 第 2 泳道的 admin 与 llmgw-web 跨泳道调用第 3 泳道的 llmgw-serve：平滑向右直达且按对端 Y 错开左侧入港端口，绝不撞箭头
    const llmgwServeRect = liveLayout.serviceCards.get('llmgw-serve')!.rect;
    const adminCall = liveLayout.buses.find((b) => b.key === 'cross-call-admin->llmgw-serve')!;
    const gwWebCall = liveLayout.buses.find((b) => b.key === 'cross-call-llmgw-web->llmgw-serve')!;
    const adminEnd = adminCall.segments[adminCall.segments.length - 1];
    const gwWebEnd = gwWebCall.segments[gwWebCall.segments.length - 1];
    expect(adminEnd.x2).toBe(llmgwServeRect.x - 2);
    expect(gwWebEnd.x2).toBe(llmgwServeRect.x - 2);
    expect(adminEnd.y2).toBeLessThan(gwWebEnd.y2);

    // 3) 第 3 泳道三组后端框全部直接向右汇聚入第 4 泳道共享数据底座，无需隐藏绕墙虚线
    const mainDbFeeder = liveLayout.buses.find((b) => b.key === 'data-feeder-site:main')!;
    const subDbFeeder = liveLayout.buses.find((b) => b.key === 'data-feeder-site:sub:llmgw')!;
    const internalFeeder = liveLayout.buses.find((b) => b.key === 'data-feeder-cluster:internal')!;
    expect(Boolean(mainDbFeeder.hiddenAtRest)).toBe(false);
    expect(Boolean(subDbFeeder.hiddenAtRest)).toBe(false);
    expect(Boolean(internalFeeder.hiddenAtRest)).toBe(false);
    const sharedInlet = liveLayout.buses.find((b) => b.key === 'data-inlet-shared')!;
    expect(sharedInlet.segments[0].x2).toBe(liveLayout.dataFrame.rect.x - 2);

    assertNoCardOverlapsAndNoBusCrossings(liveLayout);
  });

  it('IMP 真实 13 服务默认抽屉拓扑：前两列宽实饱满、主站前端与后端分列解耦、同框跨卡调用走右侧独立通道零撞箭头', () => {
    const impLiveProfiles = [
      'imp-admin-demo',
      'imp-api-demo',
      'imp-open-platform-api-demo',
      'imp-vendor-api-demo',
      'imp-vendor-demo',
      'cloudbridge-web-demo',
      'cloudbridge-api-demo',
      'imp-open-platform-demo',
      'imp-scan-runtime-api-demo',
      'imp-worker-generation-demo',
      'imp-worker-code-return-demo',
      'imp-worker-product-batch-demo',
      'imp-worker-common-demo',
    ];
    const impLiveGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:imp-admin-demo', rawId: 'imp-admin-demo', name: 'imp-admin-demo', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:imp-api-demo', rawId: 'imp-api-demo', name: 'imp-api-demo', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/api/', '/auth/'] },
        { id: 'service:imp-open-platform-api-demo', rawId: 'imp-open-platform-api-demo', name: 'imp-open-platform-api-demo', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/api/open-platform/', '/open/'] },
        { id: 'service:imp-vendor-api-demo', rawId: 'imp-vendor-api-demo', name: 'imp-vendor-api-demo', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/api/portal/', '/vendor-api/'] },
        { id: 'service:imp-vendor-demo', rawId: 'imp-vendor-demo', name: 'imp-vendor-demo', kind: 'service', role: 'web', roleSource: 'declared', pathPrefixes: ['/vendor/'] },
        { id: 'service:cloudbridge-web-demo', rawId: 'cloudbridge-web-demo', name: 'cloudbridge-web-demo', kind: 'service', role: 'web', roleSource: 'declared', subdomain: 'cloudbridge' },
        { id: 'service:cloudbridge-api-demo', rawId: 'cloudbridge-api-demo', name: 'cloudbridge-api-demo', kind: 'service', role: 'api', roleSource: 'declared' },
        { id: 'service:imp-open-platform-demo', rawId: 'imp-open-platform-demo', name: 'imp-open-platform-demo', kind: 'service', role: 'web', roleSource: 'declared', subdomain: 'open-platform' },
        { id: 'service:imp-scan-runtime-api-demo', rawId: 'imp-scan-runtime-api-demo', name: 'imp-scan-runtime-api-demo', kind: 'service', role: 'api', roleSource: 'declared', subdomain: 'scan-runtime' },
        { id: 'service:imp-worker-generation-demo', rawId: 'imp-worker-generation-demo', name: 'imp-worker-generation-demo', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'service:imp-worker-code-return-demo', rawId: 'imp-worker-code-return-demo', name: 'imp-worker-code-return-demo', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'service:imp-worker-product-batch-demo', rawId: 'imp-worker-product-batch-demo', name: 'imp-worker-product-batch-demo', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'service:imp-worker-common-demo', rawId: 'imp-worker-common-demo', name: 'imp-worker-common-demo', kind: 'service', role: 'worker', roleSource: 'declared' },
      ],
      edges: [
        { from: 'service:imp-vendor-demo', to: 'service:imp-vendor-api-demo', envKeys: ['VENDOR_API_URL'], dependsOn: false },
        { from: 'service:imp-vendor-api-demo', to: 'service:imp-api-demo', envKeys: ['CORE_API_URL'], dependsOn: false },
        { from: 'service:cloudbridge-web-demo', to: 'service:cloudbridge-api-demo', envKeys: ['CB_API_URL'], dependsOn: true },
      ],
      layers: [impLiveProfiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'imp-admin-demo',
          shellSource: 'declared',
          members: [
            { id: 'imp-api-demo', prefixes: ['/api/', '/auth/'] },
            { id: 'imp-open-platform-api-demo', prefixes: ['/api/open-platform/', '/open/'] },
            { id: 'imp-vendor-api-demo', prefixes: ['/api/portal/', '/vendor-api/'] },
            { id: 'imp-vendor-demo', prefixes: ['/vendor/'] },
          ],
          conflicts: [],
        },
        {
          id: 'sub:cloudbridge',
          kind: 'subdomain',
          subdomain: 'cloudbridge',
          shellId: 'cloudbridge-web-demo',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
        {
          id: 'sub:open-platform',
          kind: 'subdomain',
          subdomain: 'open-platform',
          shellId: 'imp-open-platform-demo',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
        {
          id: 'sub:scan-runtime',
          kind: 'subdomain',
          subdomain: 'scan-runtime',
          shellId: 'imp-scan-runtime-api-demo',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
      ],
    };
    const impSharedStores: PanelInfraInfo[] = [
      { id: 'redis-demo', name: 'redis-demo', dockerImage: 'redis:7', status: 'running' },
      { id: 'mysql-demo', name: 'mysql-demo', dockerImage: 'mysql:8', status: 'running' },
    ];
    const impTopo = parseTopology(impLiveProfiles, impLiveGraph, impSharedStores, 'https://main-imp.example.com');
    const impLayout = layoutDirectedArchitecture(impTopo, {
      availWidthUnits: 960,
      previewUrl: 'https://main-imp.example.com',
      entries: [{ name: '品牌商经营后台', url: 'https://main-imp.example.com/vendor/' }],
    });

    // 1) 四列全部饱满均衡（无任何瘦长柱），总高控制在 785u 以内且总宽 <= 1365u 以保障默认抽屉缩放后字号 >= 9.2px
    expect(impLayout.entryBox.w).toBeGreaterThanOrEqual(274);
    expect(impLayout.clusterFrames.find((f) => f.id === 'site:main')!.rect.w).toBeGreaterThanOrEqual(284);
    expect(impLayout.clusterFrames.find((f) => f.id === 'backend:site:main')!.rect.w).toBeGreaterThanOrEqual(292);
    expect(impLayout.dataFrame.rect.w).toBeGreaterThanOrEqual(284);
    expect(impLayout.width).toBeLessThanOrEqual(1384);
    expect(impLayout.height).toBeLessThanOrEqual(840);

    // 2) 主站前端框（imp-admin-demo -> imp-vendor-demo）垂直 18u 一步直连；imp-vendor-demo -> imp-vendor-api-demo 跨泳道平滑右指
    const adminToVendor = impLayout.buses.find((b) => b.key === 'pfx-imp-admin-demo-imp-vendor-demo')!;
    expect(adminToVendor.segments).toHaveLength(1);
    expect(adminToVendor.segments[0].x1).toBe(adminToVendor.segments[0].x2);

    const vendorToApi = impLayout.buses.find((b) => b.key === 'cross-call-imp-vendor-demo->imp-vendor-api-demo')!;
    expect(vendorToApi.segments[0].x1).toBe(impLayout.serviceCards.get('imp-vendor-demo')!.rect.right);
    expect(vendorToApi.segments[vendorToApi.segments.length - 1].x2).toBe(
      impLayout.serviceCards.get('imp-vendor-api-demo')!.rect.x - 2,
    );

    // 3) imp-vendor-api-demo -> imp-api-demo 走主站后端框右侧独立通道进入 imp-api-demo 右端口，与左侧 pfx-imp-admin-demo-imp-api-demo 彻底分边零碰撞
    const pfxToCoreApi = impLayout.buses.find((b) => b.key === 'pfx-imp-admin-demo-imp-api-demo')!;
    const vendorApiToCoreApi = impLayout.buses.find(
      (b) => b.key === 'same-cluster-call-imp-vendor-api-demo->imp-api-demo',
    )!;
    const impApiRect = impLayout.serviceCards.get('imp-api-demo')!.rect;
    expect(pfxToCoreApi.segments[pfxToCoreApi.segments.length - 1].x2).toBe(impApiRect.x - 2);
    expect(vendorApiToCoreApi.segments[vendorApiToCoreApi.segments.length - 1].x2).toBe(impApiRect.right + 2);

    assertNoCardOverlapsAndNoBusCrossings(impLayout);
  });

  it('覆盖四泳道边界契约：拆分子框独立折叠、双泳道同站数据馈线唯一 key、第 2 泳道右侧跨泳道与同框绕行共享端口、纯后台项目网关兜底连线', () => {
    // 1) 主站含 3 个前端 WEB 成员（shell -> web2，shell -> web3 跨过 web2 走右侧绕行）+ 2 个后端 API（前后两框均访问数据库）
    const splitProfiles = ['web-shell', 'web-mid', 'web-bot', 'api-core', 'api-pay'];
    const splitGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:web-shell', rawId: 'web-shell', name: 'web-shell', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:web-mid', rawId: 'web-mid', name: 'web-mid', kind: 'service', role: 'web', roleSource: 'declared', pathPrefixes: ['/mid/'] },
        { id: 'service:web-bot', rawId: 'web-bot', name: 'web-bot', kind: 'service', role: 'web', roleSource: 'declared', pathPrefixes: ['/bot/'] },
        { id: 'service:api-core', rawId: 'api-core', name: 'api-core', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/api/'] },
        { id: 'service:api-pay', rawId: 'api-pay', name: 'api-pay', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/pay/'] },
        { id: 'infra:mongodb', rawId: 'mongodb', name: 'MongoDB 8', kind: 'infra', dockerImage: 'mongo:8.0' },
      ],
      edges: [
        { from: 'service:web-shell', to: 'infra:mongodb', envKeys: ['SSR_DB'], dependsOn: false },
        { from: 'service:api-core', to: 'infra:mongodb', envKeys: ['MONGODB_URI'], dependsOn: true },
      ],
      layers: [splitProfiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'web-shell',
          shellSource: 'declared',
          members: [
            { id: 'web-mid', prefixes: ['/mid/'] },
            { id: 'web-bot', prefixes: ['/bot/'] },
            { id: 'api-core', prefixes: ['/api/'] },
            { id: 'api-pay', prefixes: ['/pay/'] },
          ],
          conflicts: [],
        },
      ],
    };
    const splitTopo = parseTopology(splitProfiles, splitGraph, infra, 'https://split.example.com');
    const expandedSplit = layoutDirectedArchitecture(splitTopo, { availWidthUnits: 1020 });

    // a) 全部 bus key 严格唯一（前后拆分子框同时访问数据库绝不撞 data-feeder-site:main key）
    const busKeys = expandedSplit.buses.map((b) => b.key);
    expect(new Set(busKeys).size).toBe(busKeys.length);
    expect(busKeys).toContain('data-feeder-site:main');
    expect(busKeys).toContain('data-feeder-lane2:site:main');

    // b) web-shell 右边框同时发出同框跨卡绕行边（-> web-bot）与跨泳道边（-> api-core、-> api-pay）：右侧出线端口 Y 严格两两不同
    const rightOutBuses = expandedSplit.buses.filter((b) =>
      ['pfx-web-shell-web-bot', 'pfx-web-shell-api-core', 'pfx-web-shell-api-pay'].includes(b.key),
    );
    expect(rightOutBuses).toHaveLength(3);
    const startYs = rightOutBuses.map((b) => b.segments[0].y1);
    expect(new Set(startYs).size).toBe(3);
    assertNoCardOverlapsAndNoBusCrossings(expandedSplit);

    // c) 折叠主站入口框（site:main）时，仅收起第 2 泳道的 3 张前端卡片，第 3 泳道的 backend:site:main 依然独立展开保留 2 张 API 卡片
    const entryFolded = layoutDirectedArchitecture(splitTopo, {
      availWidthUnits: 1020,
      collapsedClusters: new Set(['site:main']),
    });
    expect(entryFolded.clusterFrames.find((f) => f.id === 'site:main')?.collapsed).toBe(true);
    expect(entryFolded.clusterFrames.find((f) => f.id === 'backend:site:main')?.collapsed).toBe(false);
    expect(entryFolded.serviceCards.has('api-core')).toBe(true);
    expect(entryFolded.serviceCards.has('api-pay')).toBe(true);
    assertNoCardOverlapsAndNoBusCrossings(entryFolded);

    // 2) 纯后台 Worker / 内网服务分支（无任何第 2 泳道公网站点）：网关自动兜底连向第 3 泳道框，绝不悬空断联
    const workerOnlyProfiles = ['job-sync', 'job-clean', 'internal-rpc'];
    const workerOnlyGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:job-sync', rawId: 'job-sync', name: 'job-sync', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'service:job-clean', rawId: 'job-clean', name: 'job-clean', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'service:internal-rpc', rawId: 'internal-rpc', name: 'internal-rpc', kind: 'service', role: 'api', roleSource: 'declared' },
      ],
      edges: [],
      layers: [workerOnlyProfiles],
      sites: [],
    };
    const workerOnlyTopo = parseTopology(workerOnlyProfiles, workerOnlyGraph, infra, 'https://jobs.example.com');
    const workerOnlyLayout = layoutDirectedArchitecture(workerOnlyTopo, { availWidthUnits: 1020 });
    const entryBuses = workerOnlyLayout.buses.filter((b) => b.kind === 'entry');
    expect(entryBuses.length).toBeGreaterThanOrEqual(2);
    expect(entryBuses.every((b) => b.dashed)).toBe(true);
    // 纯后台分支选中网关时，兜底连接的后台服务同步高亮为 downstream，反向选中服务时网关高亮为 upstream
    expect(computeFocusRelation(workerOnlyTopo, 'entry', 'job-sync')).toBe('downstream');
    expect(computeFocusRelation(workerOnlyTopo, 'entry', 'internal-rpc')).toBe('downstream');
    expect(computeFocusRelation(workerOnlyTopo, 'job-sync', 'entry')).toBe('upstream');
    assertNoCardOverlapsAndNoBusCrossings(workerOnlyLayout);

    // 3) 超长复合子站标题 + 入口按钮在列宽上限下自动折行增高 headerRect（不截断、不遮挡下方卡片）
    const longSubName = 'enterprise-global-cross-border-supply-chain-settlement-portal';
    const longSubProfiles = ['sub-web', 'sub-api'];
    const longSubGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:sub-web', rawId: 'sub-web', name: 'sub-web', kind: 'service', role: 'web', roleSource: 'declared', subdomain: longSubName },
        { id: 'service:sub-api', rawId: 'sub-api', name: 'sub-api', kind: 'service', role: 'api', roleSource: 'declared' },
      ],
      edges: [{ from: 'service:sub-web', to: 'service:sub-api', envKeys: ['API'], dependsOn: true }],
      layers: [longSubProfiles],
      sites: [
        {
          id: `sub:${longSubName}`,
          kind: 'subdomain',
          subdomain: longSubName,
          shellId: 'sub-web',
          shellSource: 'declared',
          members: [],
          conflicts: [],
        },
      ],
    };
    const longSubTopo = parseTopology(longSubProfiles, longSubGraph, infra, 'https://main-demo.example.com');
    const longSubLayout = layoutDirectedArchitecture(longSubTopo, {
      availWidthUnits: 1020,
      previewUrl: 'https://main-demo.example.com',
      entries: [{ name: '跨境结算门户预览', url: `https://${longSubName}.main-demo.example.com` }],
    });
    const longSubEntryFrame = longSubLayout.clusterFrames.find((f) => f.id === `site:sub:${longSubName}`)!;
    const longSubCard = longSubLayout.serviceCards.get('sub-web')!;
    // 长标题占 2 行 + 右侧入口胶囊自动换行至独立第 3 行：预留 >= 64u 高度（40 + 4 + 22 = 66），绝不压住首张卡片
    expect(longSubEntryFrame.headerRect.h).toBeGreaterThanOrEqual(64);
    expect(longSubCard.rect.y).toBeGreaterThanOrEqual(longSubEntryFrame.headerRect.bottom + 8);
    assertNoCardOverlapsAndNoBusCrossings(longSubLayout);

    // 3b) 短标题复合主站 + 26 汉字超长公开入口名称：入口胶囊在 headerRect 内自动折行并动态撑高 headerOffset，绝不溢出右侧泳道
    const longEntryNameLayout = layoutDirectedArchitecture(splitTopo, {
      availWidthUnits: 1020,
      previewUrl: 'https://split.example.com',
      entries: [
        {
          name: '企业级全链路多租户统一身份认证与跨境供应链协同门户入口',
          url: 'https://split.example.com',
        },
      ],
    });
    const mainFrameWithLongEntry = longEntryNameLayout.clusterFrames.find((f) => f.id === 'site:main')!;
    const firstShellInLongEntry = longEntryNameLayout.serviceCards.get('web-shell')!;
    expect(mainFrameWithLongEntry.headerRect.h).toBeGreaterThan(44);
    expect(firstShellInLongEntry.rect.y).toBeGreaterThanOrEqual(mainFrameWithLongEntry.headerRect.bottom + 8);
    assertNoCardOverlapsAndNoBusCrossings(longEntryNameLayout);

    // 4) 仅含 Worker 子域壳 + 内网服务（无第 2 泳道公网框）：Worker 子域被归入第 3 泳道后，网关兜底焦点仍准确覆盖全部后台服务
    const subWorkerProfiles = ['worker-sub', 'internal-svc'];
    const subWorkerGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:worker-sub', rawId: 'worker-sub', name: 'worker-sub', kind: 'service', role: 'worker', roleSource: 'declared', subdomain: 'wsub' },
        { id: 'service:internal-svc', rawId: 'internal-svc', name: 'internal-svc', kind: 'service', role: 'api', roleSource: 'declared' },
      ],
      edges: [],
      layers: [subWorkerProfiles],
      sites: [
        { id: 'sub:wsub', kind: 'subdomain', subdomain: 'wsub', shellId: 'worker-sub', shellSource: 'declared', members: [], conflicts: [] },
      ],
    };
    const subWorkerTopo = parseTopology(subWorkerProfiles, subWorkerGraph, infra, 'https://w.example.com');
    expect(computeFocusRelation(subWorkerTopo, 'entry', 'worker-sub')).toBe('downstream');
    expect(computeFocusRelation(subWorkerTopo, 'entry', 'internal-svc')).toBe('downstream');
    expect(computeFocusRelation(subWorkerTopo, 'internal-svc', 'entry')).toBe('upstream');

    // 5) 第 3 泳道同时存在 4 条跨框右侧通道调用与数据主干时：第 4 条跨框竖槽与数据主干 X 严格分离不共线
    const fourCallProfiles = ['web-a', 'api-1', 'api-2', 'api-3', 'api-4', 'job-target'];
    const fourCallGraph: ServiceGraphView = {
      nodes: [
        { id: 'service:web-a', rawId: 'web-a', name: 'web-a', kind: 'service', role: 'web', roleSource: 'declared' },
        { id: 'service:api-1', rawId: 'api-1', name: 'api-1', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/a1/'] },
        { id: 'service:api-2', rawId: 'api-2', name: 'api-2', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/a2/'] },
        { id: 'service:api-3', rawId: 'api-3', name: 'api-3', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/a3/'] },
        { id: 'service:api-4', rawId: 'api-4', name: 'api-4', kind: 'service', role: 'api', roleSource: 'declared', pathPrefixes: ['/a4/'] },
        { id: 'service:job-target', rawId: 'job-target', name: 'job-target', kind: 'service', role: 'worker', roleSource: 'declared' },
        { id: 'infra:mongodb', rawId: 'mongodb', name: 'MongoDB 8', kind: 'infra', dockerImage: 'mongo:8.0' },
      ],
      edges: [
        { from: 'service:api-1', to: 'service:job-target', envKeys: ['J'], dependsOn: false },
        { from: 'service:api-2', to: 'service:job-target', envKeys: ['J'], dependsOn: false },
        { from: 'service:api-3', to: 'service:job-target', envKeys: ['J'], dependsOn: false },
        { from: 'service:api-4', to: 'service:job-target', envKeys: ['J'], dependsOn: false },
        { from: 'service:api-1', to: 'infra:mongodb', envKeys: ['DB'], dependsOn: true },
      ],
      layers: [fourCallProfiles],
      sites: [
        {
          id: 'main',
          kind: 'main',
          shellId: 'web-a',
          shellSource: 'declared',
          members: [
            { id: 'api-1', prefixes: ['/a1/'] },
            { id: 'api-2', prefixes: ['/a2/'] },
            { id: 'api-3', prefixes: ['/a3/'] },
            { id: 'api-4', prefixes: ['/a4/'] },
          ],
          conflicts: [],
        },
      ],
    };
    const fourCallTopo = parseTopology(fourCallProfiles, fourCallGraph, infra, 'https://fc.example.com');
    const fourCallLayout = layoutDirectedArchitecture(fourCallTopo, {
      availWidthUnits: 1020,
      collapsedClusters: new Set(['backend:site:main']),
    });
    // 同时检验折叠态「展开 (4)」按钮宽度纳入标题折行预算后零遮挡
    const collapsedBackendFrame = fourCallLayout.clusterFrames.find((f) => f.id === 'backend:site:main')!;
    expect(collapsedBackendFrame.collapsedRect!.y).toBeGreaterThanOrEqual(
      collapsedBackendFrame.headerRect.bottom + 8,
    );
    const expandedFourCall = layoutDirectedArchitecture(fourCallTopo, { availWidthUnits: 1020 });
    const fourthInterCall = expandedFourCall.buses.find((b) => b.key === 'cross-call-api-4->job-target')!;
    const dataFeeder = expandedFourCall.buses.find((b) => b.key === 'data-feeder-site:main')!;
    const fourthVerticalX = fourthInterCall.segments.find((s) => s.x1 === s.x2)!.x1;
    const dataRailVerticalX = dataFeeder.segments[dataFeeder.segments.length - 1].x2;
    expect(fourthVerticalX).toBeLessThan(dataRailVerticalX - 6);
    assertNoCardOverlapsAndNoBusCrossings(expandedFourCall);
  });
});
