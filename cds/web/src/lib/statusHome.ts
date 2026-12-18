import type { UptimeTargetSummary } from './monitorCenter';
import { assessCell, assessFreshness } from './ownerBoard';

export type HomeState = 'down' | 'overdue' | 'unknown' | 'paused' | 'up';
export const HOME_STATES: Record<HomeState, string> = {
  down: '待处理', overdue: '检查逾期', unknown: '待确认', paused: '已暂停', up: '正常',
};
const ORDER: Record<HomeState, number> = { down: 0, overdue: 1, unknown: 2, paused: 3, up: 4 };

export function homeState(target: UptimeTargetSummary, now: number): HomeState {
  if (target.status === 'paused' || target.enabled === false || target.excluded) return 'paused';
  const freshness = assessFreshness(target, now);
  if (target.status !== 'down' && (target.lastSample?.noData || freshness === 'never')) return 'unknown';
  const state = assessCell(target, freshness);
  return state === 'stale' ? 'unknown' : state;
}

export function sortHomeTargets(targets: readonly UptimeTargetSummary[], now: number): UptimeTargetSummary[] {
  return [...targets].sort((a, b) => ORDER[homeState(a, now)] - ORDER[homeState(b, now)] || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
}

export function businessProjects(targets: readonly UptimeTargetSummary[], now: number) {
  const groups = new Map<string, UptimeTargetSummary[]>();
  for (const target of targets.filter((t) => t.source === 'custom')) {
    const group = groups.get(target.projectId) ?? [];
    group.push(target);
    groups.set(target.projectId, group);
  }
  return [...groups].map(([id, entries]) => {
    const ordered = sortHomeTargets(entries, now);
    const counts = Object.fromEntries(Object.keys(HOME_STATES).map((state) => [state, entries.filter((t) => homeState(t, now) === state).length])) as Record<HomeState, number>;
    return { id, name: entries.find((t) => t.projectName)?.projectName || id || '未归属项目', targets: ordered, counts, state: homeState(ordered[0], now) };
  }).sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.name.localeCompare(b.name, 'zh-CN'));
}

/** 说明绑定结构化指标 ID，不从名字或错误文本猜测指标含义。 */
export function explainTarget(target: UptimeTargetSummary): { meaning: string; impact: string; action: string } {
  if (target.collectionMembers || target.id.startsWith('monitor@self-collection-')) return {
    meaning: '统一读取同一数据源的检查结果。一次读取失败会影响多项指标，合并为本事件。',
    impact: '内部指标暂时无法更新；是否影响实际业务需要结合独立外部检查判断。',
    action: '先查看独立故障入口，再由管理员核查主机负载、网络与自检接口。不要根据多个超时重复部署。',
  };
  if (target.lastSample?.noData) return {
    meaning: '本轮未取得有效读数，暂时不能判断这一项是否正常。',
    impact: '没有数据不等于业务故障，也不能解除历史故障。',
    action: '查看同项目的“自检数据获取”事件，先恢复采集，再复核本项指标。',
  };
  const guidance = target.healthCheck?.guidance;
  if (guidance) return { meaning: guidance.target, impact: guidance.impact, action: guidance.action };
  switch (target.healthCheck?.componentId) {
    case 'webhook.dispatch-unresolved':
      return {
        meaning: '检查是否还有代码推送触发的部署任务未成功派发。每次检查可能读到同一批积压任务。',
        impact: '新代码可能尚未部署；仅凭这一项不能断言当前线上业务不可用。',
        action: '进入项目的部署记录，核对失败任务、目标分支和版本，处理阻塞后重新部署，再回到这里检查。',
      };
    case 'api.branches-p95-ms':
      return {
        meaning: '检查首屏接口的响应速度：P95 表示 95% 的请求在这个时间内完成。',
        impact: '超过阈值说明部分请求变慢；缺少样本或读数时无法判断速度。',
        action: '查看近期请求样本与服务日志，确认是否有慢请求；没有流量时等待新样本。',
      };
    default:
      return target.healthCheck ? {
        meaning: '检查业务上报的这一项指标是否满足设定条件。',
        impact: '异常表示这项检查未通过，业务影响需结合实际任务和服务记录确认。',
        action: '核对下方检查结果与相关业务记录，处理原因后点击「立即检查」复核。',
      } : {
        meaning: target.observeMode === 'passive' ? '根据真实业务调用的结果检查运行情况。没有调用时无法确认业务是否正常。' : '按设定间隔执行检查，确认目标是否满足监控条件。',
        impact: '结果反映本监控所覆盖的路径，不能代表未接入检查的业务。',
        action: '查看最近检查结果与故障记录，排查目标服务后点击「立即检查」复核。',
      };
  }
}

export type StatusHomeView = 'home' | 'catalog' | 'history' | 'owner' | 'all' | 'detail';
export function readStatusLocation(params: URLSearchParams): { view: StatusHomeView; targetId: string | null } {
  const targetId = params.get('target');
  if (targetId && params.get('incident')) return { view: 'home', targetId };
  if (targetId) return { view: 'detail', targetId };
  const view = params.get('view');
  return { view: view === 'catalog' || view === 'history' || view === 'owner' || view === 'all' ? view : 'home', targetId: null };
}

/** 同项目的基础设施记录可能没有名称，不能覆盖已有的业务项目名称。 */
export function catalogProjects(targets: readonly UptimeTargetSummary[]): Map<string, string> {
  const projects = new Map<string, string>();
  for (const target of targets) {
    projects.set(target.projectId, target.projectName || projects.get(target.projectId) || target.projectId || '未归属项目');
  }
  return projects;
}

/** 结论依据最近一笔证据，历史窗口与事件处理时长分开表达。 */
export function targetStory(target: UptimeTargetSummary, now: number) {
  const state = homeState(target, now);
  const sample = target.lastSample;
  const guidance = target.healthCheck?.guidance;
  const name = guidance?.target || target.name;
  const window = guidance?.windowSeconds;
  const unavailable = (title: string, evidence: string) => ({ title, evidence, state, incomplete: true });
  if (state === 'paused') return unavailable(name + '已暂停检查', target.pausedReason || '暂停期间没有新结果');
  if (!sample) return unavailable(name + '还没有检查记录', '等待第一次检查');
  const retained = state === 'down' ? '上次问题尚未关闭。' : '';
  if (sample.noData) return unavailable(name + '本次未取得读数', retained + '请先核对采集接口。');
  if (assessFreshness(target, now) !== 'fresh') {
    return unavailable(name + '没有按时更新', retained + '请核对检查器运行记录。');
  }
  if (state === 'unknown') return unavailable(name + '还缺有效样本', retained + '等待新的业务结果。');
  const reading = sample.measurement;
  const actual = reading?.actual;
  if (window && (actual == null || typeof actual === 'boolean' || actual === '')) {
    return unavailable(name + '本次没有统计值', retained + '请检查采集接口是否返回了这项指标。');
  }
  const period = window && (window % 3600 === 0 ? window / 3600 + ' 小时' : window % 60 === 0 ? window / 60 + ' 分钟' : window + ' 秒');
  const comparison = guidance?.readingLabel && actual != null ? `${guidance.readingLabel} ${actual}` : reading && actual != null
    ? `读数 ${actual}，要求 ${({ eq: '=', ne: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥' })[reading.op]} ${reading.expected}`
    : sample.code ? `HTTP ${sample.code}` : '';
  const evidence = period ? `检查前 ${period} · ${comparison}。当前情况还需要实时检查。` : comparison;
  const title = !sample.up && guidance ? guidance.issue
    : sample.up && state === 'down' ? name + '最新检查通过，等待确认恢复'
    : !sample.up ? name + '最近一次检查未通过'
    : period ? name + '最近一次统计达标' : name;
  return { title, evidence, state, incomplete: false };
}
