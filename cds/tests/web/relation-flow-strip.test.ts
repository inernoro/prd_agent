/**
 * 关系流向条（RelationFlowStrip，2026-09-16）的守卫。
 *
 * 缩略卡此前画的是缩略版二维图，固定 180px 高、只按宽度缩放，宽屏上被裁得只剩「入口」
 * 一枚节点——文案说 2 个服务挂在壳下面，图里一个都没有。这类「裁掉一半」不会红、不会报错，
 * 只有真人看一眼才发现，所以钉成机械判据：流向条必须列全每个服务与基础设施。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FlowFacts, layoutFlow, RelationFlowStrip, RelationFlowSkeleton } from '../../web/src/components/branch/RelationFlowStrip.js';
import { RelationCardSkeleton } from '../../web/src/components/branch/RelationCard.js';
import { formatDeployedAgo, formatUptime } from '../../web/src/components/branch/OverviewPanel.js';
import { relationHeadline, type RelationPayload } from '../../web/src/components/branch/RelationGraph.js';

const SRC = path.resolve(__dirname, '../../web/src');
/** 扫源码只扫会执行的部分：注释里为讲病根会原样引用错误写法（predicate-and-wiring-discipline 形状 6）。 */
const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

function payload(): RelationPayload {
  return {
    branchId: 'b', projectId: 'p', branch: 'main', status: 'running',
    graph: {
      nodes: [
        { id: 'service:admin-web', rawId: 'admin-web', name: 'admin-web', kind: 'service', pathPrefixes: ['/'], role: 'web' },
        { id: 'service:api', rawId: 'api', name: 'api', kind: 'service', pathPrefixes: ['/api/', '/hubs/'], role: 'api' },
        { id: 'service:files', rawId: 'files', name: 'files', kind: 'service', pathPrefixes: ['/files/'], role: 'api' },
        { id: 'service:cron', rawId: 'cron', name: 'cron', kind: 'service', role: 'worker' },
        { id: 'infra:mongo', name: 'mongo', kind: 'infra', dockerImage: 'mongo:7' },
        { id: 'infra:redis', name: 'redis', kind: 'infra', dockerImage: 'redis:7' },
      ],
      edges: [
        { from: 'service:api', to: 'infra:mongo', envKeys: ['MONGO_URL'], dependsOn: false },
        { from: 'service:api', to: 'infra:redis', envKeys: ['REDIS_URL'], dependsOn: false },
        { from: 'service:files', to: 'infra:redis', envKeys: ['REDIS_URL'], dependsOn: false },
        { from: 'service:cron', to: 'infra:mongo', envKeys: ['MONGO_URL'], dependsOn: false },
      ],
      layers: [['admin-web'], ['api', 'files', 'cron']],
      sites: [
        { id: 'main', kind: 'main', shellId: 'admin-web', shellSource: 'declared', members: [{ id: 'api', prefixes: ['/api/', '/hubs/'] }, { id: 'files', prefixes: ['/files/'], viaConvention: true }], conflicts: [] },
      ],
      internal: ['cron'],
    },
    lint: { findings: [{ rule: 'prefix-by-convention', severity: 'warn', services: ['files'], message: '/files/ 只是按名兜底', fix: '写上 cds.path-prefix' }], summary: { errors: 0, warnings: 1, infos: 0 } },
    references: [],
  };
}

describe('layoutFlow', () => {
  it('列全每个服务与基础设施：壳一列、前缀成员与内网服务一列、共享基础设施一列，一个都不能少', () => {
    const m = layoutFlow(payload(), 'main.example.test');
    expect(m.entry.name).toBe('main.example.test');
    expect(m.shells.map((c) => c.id)).toEqual(['admin-web']);
    expect(m.members.map((c) => c.id)).toEqual(['api', 'files', 'cron']);
    expect(m.tail.map((c) => c.id)).toEqual(['infra:mongo', 'infra:redis']);
    const all = new Set([...m.shells, ...m.members, ...m.tail].map((c) => c.id));
    for (const n of payload().graph.nodes) expect(all.has(n.rawId ?? n.id), n.id).toBe(true);
  });
  it('前缀写在节点里；按名推断的成员标 inferred 并挂问题数；壳到成员只给前缀成员连线', () => {
    const m = layoutFlow(payload());
    expect(m.members[0].sub).toBe('/api/ · /hubs/');
    expect(m.members[1]).toMatchObject({ inferred: true, problem: 'warn', problemCount: 1 });
    expect(m.members[2].sub).toContain('内网');
    expect(m.shellLinks).toEqual([{ from: 0, to: 0, kind: 'prefix' }, { from: 0, to: 1, kind: 'prefix' }]);
    expect(m.tailLinks).toEqual([
      { from: 0, to: 0, kind: 'call' }, { from: 0, to: 1, kind: 'call' }, { from: 1, to: 1, kind: 'call' }, { from: 2, to: 0, kind: 'call' },
    ]);
  });
  it('事实行的六个数字与图同源', () => {
    const m = layoutFlow(payload());
    expect(m.facts).toEqual({ sites: 1, services: 4, prefixes: 3, subdomains: 0, infra: 2, refs: 0, errors: 0, warnings: 1 });
  });
  it('主域名没有壳时不静默：壳列放一枚说明 chip，其余服务仍全部出现', () => {
    const p = payload();
    p.graph.sites[0].shellId = undefined;
    const m = layoutFlow(p);
    expect(m.shells[0].id).toBe('no-shell');
    expect(m.members.map((c) => c.id).sort()).toEqual(['admin-web', 'api', 'cron', 'files']);
  });
});

describe('子域泳道（2026-09-30：8 个子域壳曾和主域名壳挤在同一列）', () => {
  function withSubs(): RelationPayload {
    const p = payload();
    p.graph.nodes.push(
      { id: 'service:portal', rawId: 'portal', name: 'portal', kind: 'service', subdomain: 'portal', role: 'web' },
      { id: 'service:worker', rawId: 'worker', name: 'worker', kind: 'service', subdomain: 'worker', role: 'worker' },
    );
    p.graph.sites.push(
      { id: 'sub:portal', kind: 'subdomain', subdomain: 'portal', shellId: 'portal', shellSource: 'declared', members: [], conflicts: [] },
      { id: 'sub:worker', kind: 'subdomain', subdomain: 'worker', shellId: 'worker', shellSource: 'declared', members: [], conflicts: [] },
      // 同一服务既是主域名前缀成员又是子域壳：两处都要出现
      { id: 'sub:api', kind: 'subdomain', subdomain: 'api', shellId: 'api', shellSource: 'declared', members: [], conflicts: [] },
    );
    return p;
  }
  it('只有壳的子域进 subsites，不进壳列；壳列只剩主域名壳', () => {
    const m = layoutFlow(withSubs());
    expect(m.shells.map((c) => c.id)).toEqual(['admin-web']);
    expect(m.subsites.map((c) => c.id)).toEqual(['portal', 'worker', 'api']);
    expect(m.subsites[0].sub).toBe('子域 portal');
    expect(m.members.map((c) => c.id)).toContain('api');
    const all = new Set([...m.shells, ...m.members, ...m.subsites, ...m.tail].map((c) => c.id));
    for (const n of withSubs().graph.nodes) expect(all.has(n.rawId ?? n.id), n.id).toBe(true);
  });
  it('渲染成独立的子域泳道（网格），主域名泳道不再被拉高', () => {
    const html = renderToStaticMarkup(createElement(RelationFlowStrip, { model: layoutFlow(withSubs()) }));
    expect(html).toContain('data-testid="relation-strip-subsites"');
    expect(html).toContain('子域 · 3 个');
    expect(html).toContain('repeat(auto-fill');
    for (const id of ['portal', 'worker']) expect(html).toContain(`data-node="${id}"`);
  });
});

describe('RelationFlowStrip 渲染', () => {
  it('每个服务与基础设施都渲染成 data-node，出问题的节点带 data-problem', () => {
    const html = renderToStaticMarkup(createElement(RelationFlowStrip, { model: layoutFlow(payload(), 'main.example.test') }));
    for (const id of ['admin-web', 'api', 'files', 'cron', 'infra:mongo', 'infra:redis']) expect(html, id).toContain(`data-node="${id}"`);
    expect(html).toContain('data-problem="warn"');
    expect(html).toContain('1 问题');
    // 前缀在节点里，不在线上
    expect(html).toContain('/api/ · /hubs/');
  });
  it('骨架与真实流向条同一副外形（同一 testid 前缀、同一圆角与底色），卡片高度不跳', () => {
    const real = renderToStaticMarkup(createElement(RelationFlowStrip, { model: layoutFlow(payload()) }));
    const ghost = renderToStaticMarkup(createElement(RelationFlowSkeleton, { note: '正在算' }));
    for (const cls of ['rounded-[0.75rem]', 'bg-[hsl(var(--surface-sunken))]', 'pb-4', 'pt-3.5']) { expect(real).toContain(cls); expect(ghost).toContain(cls); }
  });
  it('徽标不占语义色：redis 不用 --bad，mongo 不用 --ok（红色只在「坏了」时出现）', () => {
    const src = fs.readFileSync(path.join(SRC, 'components/branch/RelationFlowStrip.tsx'), 'utf8');
    const kindLine = src.split('\n').find((l) => l.startsWith('const KIND_TOKEN'))!;
    // 词边界：徽标用的是 --badge-* 对，它的前缀恰好是 --bad，不加边界会误报
    expect(kindLine).not.toMatch(/--(bad|ok|warn)\b/);
    const graph = fs.readFileSync(path.join(SRC, 'components/branch/RelationGraph.tsx'), 'utf8');
    expect(graph).not.toContain("'--bad' : '--ok'");
  });
});

describe('关系卡接进总览面板，不再常驻页签之上', () => {
  it('RelationCard 只在 OverviewPanel 的 relationSlot 里出现，且带主入口域名与去配置落点', () => {
    const drawer = fs.readFileSync(path.join(SRC, 'components/BranchDetailDrawer.tsx'), 'utf8');
    const uses = drawer.match(/<RelationCard\b/g) ?? [];
    expect(uses).toHaveLength(1);
    expect(drawer).toMatch(/relationSlot=\{[^}]*<RelationCard[^>]*previewUrl=/);
    expect(drawer).toMatch(/<RelationCard[^>]*onConfigure=/);
    const panel = fs.readFileSync(path.join(SRC, 'components/branch/OverviewPanel.tsx'), 'utf8');
    // 判断行之下、入口之上
    expect(panel.indexOf('{relationSlot ?? null}')).toBeGreaterThan(panel.indexOf('data-testid="kpi-tiles"'));
    expect(panel.indexOf('{relationSlot ?? null}')).toBeLessThan(panel.indexOf('<EntryCards'));
  });
  it('关系卡不再给流向条一个固定高度的盒子（那正是被裁掉一半的根因）', () => {
    const card = fs.readFileSync(path.join(SRC, 'components/branch/RelationCard.tsx'), 'utf8');
    expect(card).not.toMatch(/height: '11\.25rem'/);
    expect(card).not.toMatch(/<RelationGraph[^>]*compact/);
  });
});

describe('关系图线型有语义', () => {
  it('EDGE_STYLE 里不再给每种线配 dash：虚线只由 inferred 决定', () => {
    const graph = fs.readFileSync(path.join(SRC, 'components/branch/RelationGraph.tsx'), 'utf8');
    const block = graph.slice(graph.indexOf('const EDGE_STYLE'), graph.indexOf('const INFERRED_DASH'));
    expect(block).not.toMatch(/dash:/);
    expect(graph).toContain("strokeDasharray={e.inferred ? INFERRED_DASH : undefined}");
    // 框角与入口不再写实现术语
    const code = stripComments(graph);
    for (const jargon of ['壳在上', 'forwarder 按 host']) expect(code).not.toContain(jargon);
  });
});

describe('总览判断行的时长文案', () => {
  const t0 = Date.parse('2026-09-16T10:00:00Z');
  it('不满 1 分钟按秒计，不再显示「0 分钟」', () => {
    expect(formatUptime(new Date(t0).toISOString(), t0 + 42_000)).toBe('42 秒');
    expect(formatUptime(new Date(t0).toISOString(), t0 + 61_000)).toBe('1 分钟');
  });
  it('部署时间不满 1 分钟写「刚刚部署」', () => {
    expect(formatDeployedAgo(new Date(t0).toISOString(), t0 + 30_000)).toBe('刚刚部署');
    expect(formatDeployedAgo(new Date(t0).toISOString(), t0 + 5 * 60_000)).toBe('5 分钟前部署');
  });
});

describe('零服务的空态（2026-09-16 真站截图：master 分支一个 service 都没有）', () => {
  const empty = (): RelationPayload => ({ ...payload(), graph: { nodes: [{ id: 'infra:mongo', name: 'mongo', kind: 'infra' }], edges: [], layers: [], sites: [], internal: [] }, lint: { findings: [], summary: { errors: 0, warnings: 0, infos: 0 } } });
  it('结论不再说「体检无错误」，而是明说没有服务', async () => {
    const { relationHeadline, RELATION_EMPTY_HEADLINE } = await import('../../web/src/components/branch/RelationGraph.js');
    expect(relationHeadline(empty())).toBe(RELATION_EMPTY_HEADLINE);
  });
  it('关系图不开画布、不出图例，改出空态', async () => {
    const { RelationGraph } = await import('../../web/src/components/branch/RelationGraph.js');
    const html = renderToStaticMarkup(createElement(RelationGraph, { payload: empty() }));
    expect(html).toContain('data-testid="relation-graph-empty"');
    expect(html).not.toContain('data-testid="relation-legend"');
    expect(html).not.toContain('data-node=');
  });
  it('关系卡零服务时不出事实行与流向条（源码守卫：空态分支在 layoutFlow 之前返回）', () => {
    const card = fs.readFileSync(path.join(SRC, 'components/branch/RelationCard.tsx'), 'utf8');
    const emptyAt = card.indexOf("every((n) => n.kind !== 'service')");
    expect(emptyAt).toBeGreaterThan(0);
    expect(emptyAt).toBeLessThan(card.indexOf('const model = layoutFlow'));
    expect(card.slice(emptyAt, card.indexOf('const model = layoutFlow'))).toContain('<RelationEmptyState');
  });
  it('图例每一项不换行：窄抽屉里不许把「声明的关系」折成两行', () => {
    const graph = fs.readFileSync(path.join(SRC, 'components/branch/RelationGraph.tsx'), 'utf8');
    const legend = graph.slice(graph.indexOf('data-testid="relation-legend"'), graph.indexOf('角色是推断的'));
    const items = legend.match(/<span className="inline-flex items-center gap-1\.5[^"]*"/g) ?? [];
    expect(items.length).toBeGreaterThanOrEqual(5);
    for (const it of items) expect(it).toContain('whitespace-nowrap');
  });
});

describe('CPU 图的包裹层必须有高度', () => {
  it('「正在积累」提示的包裹 div 带 h-full：里面的 svg 是 absolute inset-0，包裹层 0 高整张图就不见了', () => {
    const panel = fs.readFileSync(path.join(SRC, 'components/branch/OverviewPanel.tsx'), 'utf8');
    expect(panel).toMatch(/<div className="relative h-full" data-testid="cpu-plot-host">\s*<StackedAreaChart/);
  });
});

describe('尺寸校准（2026-09-17「很矮小，大小不一」）', () => {
  it('chip 的高度是连接器用的同一个 ROW_H（画布 px），不再是随根字号缩的 h-11', () => {
    const html = renderToStaticMarkup(createElement(RelationFlowStrip, { model: layoutFlow(payload(), 'main-waterx-2.geole.me') }));
    const chips = html.match(/<div class="cds-relation-chip-in[^"]*" style="[^"]*"/g) ?? [];
    expect(chips.length).toBeGreaterThan(3);
    for (const c of chips) expect(c).toContain('height:52px');
    expect(html).not.toContain('cds-relation-chip-in flex h-11');
    // 连接器的 svg 高度按同一个 ROW_H 算：单行列就是 52
    expect(html).toMatch(/<svg width="56" height="52"/);
  });

  it('结论句里的壳用节点显示名，与流向条上的 chip 一致', () => {
    const p = payload();
    const shell = p.graph.nodes.find((n) => n.id === 'service:admin-web')!;
    (shell as { name: string }).name = 'admin-web（演示）';
    const line = relationHeadline(p);
    expect(line).toContain('admin-web（演示）');
    expect(line).not.toMatch(/主域名下 admin-web 是壳/);
  });
});

describe('问题卡与展开视图（2026-09-30「一边是遮挡，一边是折叠压缩」）', () => {
  it('问题卡上下堆叠：规则名、说明、修法各占一行，多服务列成标签', async () => {
    const { FindingsList } = await import('../../web/src/components/branch/RelationCard.js');
    const html = renderToStaticMarkup(createElement(FindingsList, {
      layout: 'grid',
      onConfigure: () => undefined,
      findings: [{ rule: 'role-by-name', severity: 'info', services: ['imp-api', 'imp-vendor-api'], message: '角色靠服务名推断', fix: '写上 cds.role' }],
    }));
    expect(html).toContain('flex min-w-0 flex-col');
    expect(html).toContain('auto-fill');
    expect(html).toContain('data-severity="info"');
    expect(html).toContain('修法：写上 cds.role');
    expect(html).toContain('aria-label="涉及的服务"');
  });
  it('展开视图是居中大浮层，不再是右侧半屏抽屉；问题带在图上方而不是 17.5rem 侧栏', () => {
    const card = stripComments(fs.readFileSync(path.join(SRC, 'components/branch/RelationCard.tsx'), 'utf8'));
    expect(card).toContain('data-testid="relation-sheet"');
    expect(card).not.toContain('w-[min(100vw,47.5rem)]');
    expect(card).not.toContain('w-[17.5rem]');
    const ws = card.slice(card.indexOf('export function RelationWorkspace'));
    expect(ws.indexOf('<FindingsList')).toBeLessThan(ws.indexOf('<RelationGraph'));
    const page = stripComments(fs.readFileSync(path.join(SRC, 'pages/BranchRelationsPage.tsx'), 'utf8'));
    expect(page).toContain('<RelationWorkspace');
    expect(page).not.toContain('w-[20rem]');
  });
});

describe('设计稿对齐（2026-09-30 用户：「按设计稿改代码」）', () => {
  it('问题卡的严重度落在整张卡上，不再用左侧色条', () => {
    const card = stripComments(fs.readFileSync(path.join(SRC, 'components/branch/RelationCard.tsx'), 'utf8'));
    expect(card).not.toMatch(/borderLeft/);
    expect(card).toContain('SEV_CARD[f.severity]');
  });
  it('展开视图：图例放底栏，手机上建议收成一行', () => {
    const card = stripComments(fs.readFileSync(path.join(SRC, 'components/branch/RelationCard.tsx'), 'utf8'));
    const ws = card.slice(card.indexOf('export function RelationWorkspace'));
    expect(ws).toContain('hideLegend');
    expect(ws).toContain('<RelationLegend');
    expect(ws).toContain('data-testid="relation-findings-more"');
  });
  it('总览行式卡：结论句完整显示，不再单行截断', () => {
    const card = stripComments(fs.readFileSync(path.join(SRC, 'components/branch/RelationCard.tsx'), 'utf8'));
    const row = card.slice(card.indexOf("variant === 'row' ? ("), card.indexOf(') : shell(tone'));
    expect(row).toContain('{relationHeadline(data)}</p>');
    expect(row).not.toMatch(/truncate[^"]*" title=\{relationHeadline/);
  });
  it('事实行：为零的子域 / 基础设施 / 跨项目引用不占位', () => {
    const html = renderToStaticMarkup(createElement(FlowFacts, { facts: { sites: 9, services: 11, prefixes: 7, subdomains: 8, infra: 0, refs: 0, errors: 0, warnings: 1 } }));
    expect(html).toContain('子域');
    expect(html).not.toContain('共享基础设施');
    expect(html).not.toContain('跨项目引用');
  });
});

describe('Codex 评审（PR #1654）', () => {
  it('P1 竖排按真实连线分组：内网服务不挂在壳下，子域壳的成员挂在它自己的壳下', async () => {
    const { stackedGroups } = await import('../../web/src/components/branch/RelationFlowStrip.js');
    const p = payload();
    p.graph.nodes.push(
      { id: 'service:portal', rawId: 'portal', name: 'portal', kind: 'service', subdomain: 'portal', role: 'web' },
      { id: 'service:docs', rawId: 'docs', name: 'docs', kind: 'service', role: 'web' },
    );
    p.graph.sites.push({ id: 'sub:portal', kind: 'subdomain', subdomain: 'portal', shellId: 'portal', shellSource: 'declared', members: [{ id: 'docs', prefixes: ['/docs/'] }], conflicts: [] });
    const { groups, loose } = stackedGroups(layoutFlow(p));
    expect(groups.map((g) => [g.shell.id, g.members.map((c) => c.id)])).toEqual([['admin-web', ['api', 'files']], ['portal', ['docs']]]);
    expect(loose.map((c) => c.id)).toEqual(['cron']);
  });
  it('P2 竖排的尾列带上「谁在用它」：数据库与跨项目引用不再是一排孤立的 chip', async () => {
    const { stackedTail, StackedFlow } = await import('../../web/src/components/branch/RelationFlowStrip.js');
    const model = layoutFlow(payload());
    expect(stackedTail(model).map((t) => [t.chip.id, t.sources])).toEqual([['infra:mongo', ['api', 'cron']], ['infra:redis', ['api', 'files']]]);
    const html = renderToStaticMarkup(createElement(StackedFlow, { model }));
    expect(html).toContain('data-tail-from="api,cron"');
    expect(html).toContain('被 api、cron 使用');
    expect(html).toContain('被 api、files 使用');
  });
  it('P2 壳经环境变量调用前缀成员时并成一条线，悬停提示里仍留着环境变量名', async () => {
    const { layoutRelations, edgeTooltip } = await import('../../web/src/components/branch/RelationGraph.js');
    const p = payload();
    p.graph.edges.push({ from: 'service:admin-web', to: 'service:api', envKeys: ['API_BASE_URL'], dependsOn: false });
    for (const width of [390, 1280]) {
      const edges = layoutRelations(p, width).edges.filter((e) => e.key.includes('api') && !e.key.includes('infra'));
      expect(edges.filter((e) => e.kind === 'call' && e.key.includes('admin-web'))).toEqual([]);
      const merged = edges.find((e) => e.kind === 'prefix' && e.alsoDepends);
      expect(merged, `宽 ${width}`).toBeTruthy();
      expect(edgeTooltip(merged!)).toBe('前缀 /api/ /hubs/ · 同时声明了依赖（API_BASE_URL）');
    }
  });
  it('P2 全屏页「只看问题」时，标题计数按显示出来的这批算，不再挂着被滤掉的建议', async () => {
    const { RelationWorkspace } = await import('../../web/src/components/branch/RelationCard.js');
    const p = payload();
    p.lint.findings.push({ rule: 'role-by-name', severity: 'info', services: ['api'], message: '角色靠名字推断', fix: '写 cds.role' });
    const all = renderToStaticMarkup(createElement(RelationWorkspace, { data: p }));
    const only = renderToStaticMarkup(createElement(RelationWorkspace, { data: p, onlyProblems: true }));
    expect(all).toContain('需要处理 · 2 条');
    expect(all).toContain('>1 建议</span>');
    expect(only).toContain('需要处理 · 1 条');
    expect(only).not.toContain(' 建议</span>');
  });
});

describe('抽屉宽度紧凑四泳道与未引用存储折叠（2026-12-15）', () => {
  it('桌面右侧详情抽屉（~768px 内容宽）足以容纳四泳道横排，不再强制退化为千像素竖排树', async () => {
    const { flowRowMin } = await import('../../web/src/components/branch/RelationFlowStrip.js');
    const m = layoutFlow(payload(), 'main-prd-agent.miduo.org');
    expect(flowRowMin(m) + 28).toBeLessThanOrEqual(760);
    const html = renderToStaticMarkup(createElement(RelationFlowStrip, { model: m }));
    expect(html).toContain('1. 公网网关');
    expect(html).toContain('2. 站点入口壳');
    expect(html).toContain('3. 前缀与内网');
    expect(html).toContain('4. 已引用存储');
  });

  it('默认隐藏没有任何服务直接引用的无关共享基础设施，只展示已引用实例并提供展开按钮', () => {
    const p = payload();
    p.graph.nodes.push(
      { id: 'infra:orphan-redis-1', name: '临时测试 Redis 1', kind: 'infra', dockerImage: 'redis:7' },
      { id: 'infra:orphan-redis-2', name: '临时测试 Redis 2', kind: 'infra', dockerImage: 'redis:7' },
      { id: 'infra:orphan-db-3', name: '临时测试 DB 3', kind: 'infra', dockerImage: 'mongo:7' },
    );
    const m = layoutFlow(p, 'main-prd-agent.miduo.org');
    expect(m.tail).toHaveLength(5);
    const html = renderToStaticMarkup(createElement(RelationFlowStrip, { model: m }));
    expect(html).toContain('data-node="infra:mongo"');
    expect(html).toContain('data-node="infra:redis"');
    expect(html).not.toContain('data-node="infra:orphan-redis-1"');
    expect(html).toContain('data-testid="relation-toggle-unlinked-infra"');
    expect(html).toContain('+3 未引用共享实例');
  });

  it('仅由壳服务或独立子域壳直连的共享存储仍判定为已引用，不会被误折进「未引用共享实例」', () => {
    const p = payload();
    p.graph.nodes.push(
      { id: 'infra:shell-only-db', name: '壳直连专属库', kind: 'infra', dockerImage: 'postgres:16' },
      { id: 'infra:orphan-cache', name: '真正未引用缓存', kind: 'infra', dockerImage: 'redis:7' },
    );
    p.graph.edges.push({ from: 'service:admin-web', to: 'infra:shell-only-db', kind: 'env', label: 'DATABASE_URL' });
    const m = layoutFlow(p, 'main-prd-agent.miduo.org');
    const html = renderToStaticMarkup(createElement(RelationFlowStrip, { model: m }));
    expect(html).toContain('data-node="infra:shell-only-db"');
    expect(html).not.toContain('data-node="infra:orphan-cache"');
    expect(html).toContain('+1 未引用共享实例');
  });

  it('关系卡支持「四泳道 / 仅体检」切换并在抽屉中接入「运行台」快捷跳转', () => {
    const card = stripComments(fs.readFileSync(path.join(SRC, 'components/branch/RelationCard.tsx'), 'utf8'));
    expect(card).toContain('data-testid="relation-view-toggle"');
    expect(card).toContain('data-testid="relation-view-flow"');
    expect(card).toContain('data-testid="relation-view-summary"');
    expect(card).toContain('onOpenRuntime');
    const drawer = stripComments(fs.readFileSync(path.join(SRC, 'components/BranchDetailDrawer.tsx'), 'utf8'));
    expect(drawer).toMatch(/<RelationCard[\s\S]{0,400}onOpenRuntime=\{\(\)\s*=>\s*setActiveTab\('run'\)\}/);
  });

  it('关系卡骨架按已知服务数与子域数等高预留，零服务分支保持紧凑单排不额外虚撑高度', () => {
    const rich = renderToStaticMarkup(createElement(RelationCardSkeleton, {
      variant: 'row',
      expectedServiceCount: 6,
      expectedSubdomainCount: 1,
    }));
    expect(rich).toContain('min-height:244px');
    expect(rich).toContain('w-[min(100%,26rem)]');

    const empty = renderToStaticMarkup(createElement(RelationCardSkeleton, {
      variant: 'row',
      expectedServiceCount: 0,
      expectedSubdomainCount: 0,
    }));
    expect(empty).toContain('data-testid="relation-strip-skeleton"');
    expect(empty).not.toContain('min-height:244px');
    expect(empty).not.toContain('w-[min(100%,26rem)]');
  });
});
