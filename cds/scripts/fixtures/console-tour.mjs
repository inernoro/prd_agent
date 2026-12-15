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
  createdAt: ago(2400 + i * 40), lastDeployAt: ago(4 + i * 11), lastPushAt: ago(5 + i * 11),
  commitSha: (6342483 + i * 375181).toString(16).padEnd(40, '0'),
  builder: { name: ['Lin', 'Alex', 'Taylor', 'Chen'][i % 4] }, tags: !i ? ['主干'] : [],
})));
const reports = topics.slice(0, 7).map(([, title], i) => ({
  id: 'sample-' + i, title: '界面演示 · ' + title, format: 'markdown', createdAt: ago(i * 260 + 42),
  projectId: FIXTURE_PROJECT_ID, branch: branches[i].branch, commitSha: branches[i].commitSha,
  folderId: null, verdict: i === 3 ? 'fail' : 'pass', defectCounts: { p0: 0, p1: i === 3 ? 1 : 0, p2: 0 },
}));
function read(path, params) {
  const projectId = params.get('projectId') || params.get('project');
  const project = projects.find(p => p.id === path.split('/')[3] || p.id === projectId) || projects[0];
  if (path === '/api/projects') return { projects, total: projects.length, canManageProjects: true };
  if (path === '/api/tab-title') return { title: 'CDS · 界面演示' };
  if (path === '/api/instance-catalog' || path === '/cds-instances.json') return { version: 1, instances: [] };
  if (path === '/api/branches') return { ...resolveFixture(path), branches: branches.filter(b => !projectId || b.projectId === project.id) };
  if (/^\/api\/projects\/[^/]+$/.test(path)) return project;
  if (/^\/api\/branches\/[^/]+$/.test(path)) return branches.find(b => b.id === path.split('/')[3]) || branches[0];
  if (path === '/api/reports') return { reports: reports.filter(r => !projectId || r.projectId === projectId) };
  if (path === '/api/report-folders') return { folders: [] };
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
window.EventSource = class extends EventTarget { close() {} };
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
