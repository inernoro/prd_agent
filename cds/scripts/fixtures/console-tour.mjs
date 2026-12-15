// Entry point for the standalone review file only. Never imported by the dashboard.
import { resolveFixture, isEventStream, FIXTURE_PROJECT_ID } from './mobile-layout-fixtures.mjs';
import { buildReportsOverview } from '../../src/services/acceptance-overview.ts';
import { buildPipelineOverview, buildPipelineSeries } from '../../src/services/acceptance-pipeline.ts';

const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const inventory = [
  ['MAP 平台', 'prd-agent', 'dotnet node', 'mongo redis'],
  ['MOS', 'mos', 'node python', ''],
  ['发布演练', 'release', 'golang', 'postgres'],
  ['审计中心', 'audit', 'python', 'redis'],
  ['研发动态', 'activity', 'node', 'redis'],
  ['项目工作台', 'workspace', 'python', ''],
  ['任务调度', 'jobs', 'java', 'mysql'],
  ['测试平台', 'testing', 'golang', 'mysql minio'],
  ['标识中台 4.0 (IMP)', 'imp', 'java', 'mysql redis rabbitmq'],
  ['CDS 自身', 'cds-self', 'node', ''],
  ['SDK 集成', 'sdk', 'rust', ''],
  ['WorkNote', 'worknote', 'node', ''],
  ['轻应用工作台', 'studio', 'node', ''],
  ['资源库', 'media', 'python', 'minio'],
  ['消息中心', 'message', 'node', 'redis'],
];
const topics = [
  ['main', '更新工作区导航和卡片样式'], ['feature/quick-creation', '优化快速创作的保存反馈'],
  ['feature/knowledge', '调整知识库的搜索结果'], ['feature/notifications', '增加消息的已读状态'],
  ['feature/templates', '调整模版描述'], ['fix/mobile-layout', '修复小屏工具栏换行'],
  ['feature/reports', '优化报告截图预览'], ['feature/outline', '增加大纲视图'],
  ['feature/drafts', '支持草稿恢复'], ['feature/calendar', '调整日历视图'],
  ['fix/list-order', '保持列表顺序'], ['feature/archive', '增加归档筛选'],
];
const projects = inventory.map(([name, slug, apps, infra], i) => {
  const id = i ? slug : FIXTURE_PROJECT_ID;
  const running = i < 9;
  const services = list => list.split(' ').filter(Boolean).map(key => ({
    id: key, name: key, branch: 'main', dockerImage: key + ':latest', status: running ? 'running' : 'stopped',
  }));
  const appServices = services(apps), infraServices = services(infra);
  const count = !i ? topics.length : 1 + (i * 7) % 5;
  const runningBranchCount = running ? (i ? count : 8) : 0;
  const runningServiceCount = runningBranchCount * appServices.length;
  return { id, name, slug, aliasName: name, cloneStatus: 'ready', defaultBranch: 'main', gitDefaultBranch: 'main',
    gitRepoUrl: 'https://example.invalid/demo/' + slug, branchCount: count, runningBranchCount,
    lastDeployedAt: running ? ago(1 + 17 * i * i) : null, paused: i >= 13,
    appServices, appServiceCount: count * appServices.length, runningServiceCount,
    infraServices, infraServiceCount: infraServices.length, runningInfraServiceCount: running ? infraServices.length : 0,
    resourceUsage: { projectId: id, cpuPercent: running ? 25 / (i + 1) : 0, memUsedMB: 240, runningContainers: runningServiceCount, recentBuilds1h: running ? 3 - i % 4 : 0, recentBuilds24h: 10 },
  };
});
const templates = resolveFixture('/api/branches').branches;
const branches = projects.flatMap(p => topics.slice(0, p.branchCount).map(([branch, subject], i) => ({
  ...templates[i < p.runningBranchCount ? 0 : (i === 8 ? 1 : 2)],
  id: p.id + '-' + i, projectId: p.id, branch, subject, previewSlug: p.slug + '-' + i,
  createdAt: ago(2400 + i * 40), lastDeployAt: ago(i === 8 ? 1 : 4 + i * 11), lastPushAt: ago(i === 8 ? 2 : 5 + i * 11),
  commitSha: (6342483 + i * 375181).toString(16).padEnd(40, '0'),
  builder: { name: ['林一', '小安', '季舟', '陈晨'][i % 4] }, tags: !i ? ['主干'] : [],
})));
function branchPanel(branch, field) {
  const base = { branchId: branch.id, branch: branch.branch, projectId: branch.projectId, status: branch.status };
  if (field === 'service-graph') return { ...__REVIEW_GRAPH__, ...base };
  const now = Date.now();
  const services = Object.entries(branch.services).map(([profileId, service], index) => {
    const points = Array.from({ length: 30 }, (_, i) => ({
      cpuPercent: 8 + index * 3 + Math.cos(i * .54) * 2.8 + (i === 20 ? 7 : 0),
      memUsedBytes: (100 + index * 48 + i) * 1048576, rxRate: 4096, txRate: 2048,
    }));
    if (field === 'metrics/series') return { profileId, points };
    return { profileId, containerName: service.containerName, status: service.status,
      stats: { ...points.at(-1), netRxBytes: 524288, netTxBytes: 81920, blockReadBytes: 0, blockWriteBytes: 0, pids: 4 } };
  });
  return { ...base, services, ts: now, runningCount: services.length, totalCount: services.length,
    after: now - 1800000, before: now, groupSeconds: 60 };
}
const reports = topics.slice(0, 7).map(([, title], i) => ({
  id: 'sample-' + i, title: '界面演示 · ' + title, format: 'markdown', sizeBytes: 112, reportType: 'acceptance', createdAt: ago(i * 260 + 42),
  projectId: FIXTURE_PROJECT_ID, branch: branches[i].branch, commitSha: branches[i].commitSha,
  folderId: null, verdict: i === 3 ? 'fail' : 'pass', defectCounts: { p0: 0, p1: i === 3 ? 1 : 0, p2: 0 },
}));
function read(path, params) {
  const projectId = params.get('projectId') || params.get('project');
  const project = projects.find(p => p.id === path.split('/')[3] || p.id === projectId) || projects[0];
  if (path === '/api/projects') return { projects, total: projects.length, canManageProjects: true };
  if (path === '/api/self-branches') return { branches: ['main'], current: 'main', recommended: 'main' };
  if (path.endsWith('/index-plan-summaries')) return { summaries: [] };
  const panel = path.match(/^\/api\/branches\/([^/]+)\/(metrics(?:\/series)?|service-graph)$/);
  if (panel) return branchPanel(branches.find(b => b.id === panel[1]) || branches[0], panel[2]);
  if (path === '/api/tab-title') return { title: 'CDS · 界面演示' };
  if (path === '/api/instance-catalog' || path === '/cds-instances.json') return { version: 1, instances: [] };
  if (path === '/api/branches') return { ...resolveFixture(path), branches: branches.filter(b => !projectId || b.projectId === project.id) };
  if (/^\/api\/projects\/[^/]+$/.test(path)) return project;
  if (/^\/api\/branches\/[^/]+$/.test(path)) return branches.find(b => b.id === path.split('/')[3]) || branches[0];
  if (path === '/api/reports') return { reports: reports.filter(r => !projectId || r.projectId === projectId) };
  if (path === '/api/report-folders') return { folders: [] };
  if (path === '/api/cds-system/connections') return { connections: [] };
  if (path === '/api/acceptance/templates') return { templates: [] };
  if (path === '/api/acceptance/tasks') return { tasks: [] };
  if (path === '/api/acceptance/matrix') return { tasks: [], rows: [] };
  if (path === '/api/uptime/incidents') return { incidents: [] };
  if (path === '/api/uptime/summary') {
    const time = Date.now();
    const targets = projects.slice(0, 5).map((p, i) => ({
      id: 'api-' + p.id, projectId: p.id, projectName: p.name, name: p.name + ' · 服务检查',
      branchId: p.id + '-0', profileId: 'api', probeKind: 'http', source: 'custom',
      environment: 'staging', environmentLabel: '演示环境', subscribed: true, overviewIncluded: true, functional: true,
      status: 'up', lastSample: { t: time, up: true, ms: 20 + i, code: 200 }, buckets: [],
      availability24h: 1, availability7d: 1, avgLatencyMs24h: 20 + i, sampleCount24h: 96,
      statusSince: time - 86400000, incidentCount: 0, openIncidentSince: null,
      intervalSeconds: 30, timeoutMs: 5000, probeDescription: '演示接口状态',
    }));
    return { enabled: true, generatedAt: time, intervalSeconds: 30, timeoutMs: 5000, failureThreshold: 3,
      firstDataEtaSeconds: 30, lastCycleAt: time, overall: { total: 5, up: 5, down: 0, paused: 0, unknown: 0, ok: true }, targets };
  }
  if (path === '/api/code-reviews') {
    const tasks = reports.map((item, i) => ({ id: 'review-' + i, title: topics[i][1], projectId: item.projectId,
      sourceType: 'github', sourceName: 'demo-' + i, branchName: item.branch, status: 'completed', phase: 'completed',
      progress: { totalFiles: 8, scannedFiles: 8 }, createdAt: item.createdAt, updatedAt: item.createdAt,
      delivery: { status: 'not_requested' }, findingsSummary: item.defectCounts, reportId: item.id }));
    return { ...resolveFixture(path), tasks, totals: { source: tasks.length, report: 0, all: tasks.length },
      historyCount: tasks.length, page: { offset: 0, limit: 10, total: tasks.length, nextOffset: null } };
  }
  const now = new Date(), days = Number(params.get('days') || 7);
  if (path === '/api/reports/overview') return { overview: buildReportsOverview(reports, [], { to: now, days }) };
  if (path === '/api/reports/pipeline') return {
    pipeline: buildPipelineOverview(projects, branches, reports, { now, recentDays: days }),
    series: buildPipelineSeries(projects, branches, reports, { now, days: 90 }),
  };
  if (/^\/api\/reports\/sample-/.test(path)) return { report: reports.find(r => r.id === path.split('/')[3]) };
  const data = resolveFixture(path.replace(/^\/api\/projects\/[^/]+\//, '/api/projects/' + FIXTURE_PROJECT_ID + '/'));
  if (path === '/api/auth/status') return { ...data, user: { ...data.user, name: '演示用户', githubLogin: 'demo' } };
  if (path === '/api/releases/center') {
    const row = data.rows[0];
    return { ...data, rows: projects.slice(0, 5).map((p, i) => ({ ...row, currentVersion: 'v2.4.' + i,
      target: { ...row.target, id: 'target-' + i, projectId: p.id, name: p.name, environment: 'staging' } })) };
  }
  return data ?? {};
}

// The file contains no API origin, credentials or network fallback. The document
// additionally forbids connections, external resources and form submissions.
window.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input), 'https://example.invalid/');
  const path = url.pathname.replace(/^\/_cds/, '');
  const method = init.method || (input instanceof Request ? input.method : 'GET');
  if (method.toUpperCase() !== 'GET') return Response.json({ error: 'read_only', message: '此演示仅供浏览，未保存任何更改。' }, { status: 405 });
  if (isEventStream(path)) return new Response(': demo\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  if (/^\/api\/reports\/sample-\d+\/raw$/.test(path)) return new Response('# 界面演示\n\n此处可查看报告详情。示例内容仅用于检查版面。');
  return Response.json(read(path, url.searchParams));
};
window.EventSource = class extends EventTarget {
  constructor(url) {
    super();
    if (!String(url).includes('cds-events')) return;
    const data = { currentBranch: 'main', recommendedBranch: 'main', headSha: branches[0].commitSha,
      headIso: ago(20), fetchOk: true, remoteAheadCount: 0, localAheadCount: 0, remoteAheadSubjects: [], activeSelfUpdate: null };
    const publish = () => this.dispatchEvent(new MessageEvent('self.status', {
      data: JSON.stringify({ type: 'self.status', ts: ago(0), data }),
    }));
    queueMicrotask(publish);
    this.pulse = setInterval(publish, 15000);
  }
  close() { clearInterval(this.pulse); }
};
window.open = () => null;
window.addEventListener('click', e => {
  const link = e.target.closest?.('a[href]');
  if (link && !link.getAttribute('href').startsWith('#')) e.preventDefault();
});
if (!location.hash.startsWith('#/')) history.replaceState(null, '', '#/project-list');
try {
  if (!localStorage.getItem('cds_theme')) localStorage.setItem('cds_theme', 'light');
  document.documentElement.dataset.theme = localStorage.getItem('cds_theme');
} catch { /* storage is optional in a local file */ }
