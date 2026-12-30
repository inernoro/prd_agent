import { deploymentReason, investigations, type HealingDiagnosis, type HealingTask } from '../shared/healing.js';

export interface DiagnosticAgent {
  readonly name: string;
  diagnose(task: HealingTask, signal: AbortSignal): Promise<HealingDiagnosis>;
}

type Finding = Omit<HealingDiagnosis, 'evidence'>;
function finding({ source, operation, code }: HealingTask): Finding {
  if (source === 'http') {
    if (code === 'cds.operation.busy') {
      const { finding, nextStep } = investigations[code];
      return { area: 'infrastructure', finding, nextStep };
    }
    if (code === 'branch_stop_partial' || code === 'branch_stop_unconfirmed') return {
      area: 'infrastructure',
      finding: code === 'branch_stop_partial' ? investigations.branch_stop_partial.finding : '本次停止没有获得明确的成功回执。',
      nextStep: investigations.branch_stop_partial.nextStep,
    };
    if (code === 'backup_name_conflict') return { area: 'storage', finding: '备份名称发生冲突。',
      nextStep: '核对备份清单中的同名记录和请求时间，确认是否重复提交。' };
    if (code === 'backup_storage_unwritable') return { area: 'storage', finding: '备份接口报告存储不可写，具体原因仍需核对。',
      nextStep: '只读核对备份目录的挂载模式、进程身份和可用空间。不要通过写入备份来探测权限。' };
    if (code === 'backup_storage_unavailable' || operation.endsWith('/backups')) return {
      area: 'storage', finding: '备份接口请求失败，现有证据不足以判断备份数据是否可用。',
      nextStep: '按请求 ID 核对存储访问记录和挂载模式。列表读取与创建备份需要分别验证。' };
    if (['http_502', 'http_503', 'http_504'].includes(code)) return {
      area: 'infrastructure', finding: '服务未能正常响应，可能涉及上游不可用或超时。',
      nextStep: '对照同一时段的服务就绪状态和网关超时记录，先定位失败层。' };
    return { area: 'application', finding: '服务端请求失败，尚未定位到具体组件。',
      nextStep: '按请求 ID 和时间定位首条服务端错误，核对同版本、同操作的成功请求。' };
  }
  if (source === 'browser') {
    if (code === 'network' || code === 'gateway') return { area: 'infrastructure',
      finding: '浏览器没有收到可关联的 CDS 响应，尚不能确认服务端故障。',
      nextStep: '比对同一时段的网络可达性、入口状态和服务端请求量。' };
    return { area: 'client',
      finding: code === 'render' ? '页面渲染中断，错误边界已捕获异常。' : '浏览器出现未处理的脚本异常。',
      nextStep: '使用相同页面和客户端版本复现，确认页面是否可继续操作。' };
  }
  if (source === 'deployment') {
    const reason = deploymentReason(code);
    if (reason) return { area: 'infrastructure', finding: reason.finding, nextStep: reason.nextStep };
    if (code.startsWith('build.')) return { area: 'application', finding: '部署在构建阶段失败。',
      nextStep: '核对本次提交与最近成功版本的依赖和首个编译错误。' };
    if (code.startsWith('config.')) return { area: 'application', finding: '部署被配置检查阻断。',
      nextStep: '比对服务声明和生效配置中的缺项，敏感值无需导出。' };
    return { area: 'infrastructure', finding: '部署没有完成，服务是否可用仍需独立核实。',
      nextStep: '按运行编号检查失败阶段、执行器状态和就绪记录。' };
  }
  if (source === 'job') {
    if (code === 'timeout' || code === 'interrupted' || code === 'missed') return { area: 'infrastructure',
      finding: '计划任务未按时完成，部分步骤可能已经执行。',
      nextStep: '按运行编号核对最后完成的步骤、截止时间和服务重启记录，再判断是否需要人工补偿。' };
    return { area: 'unknown', finding: '计划任务执行或产物校验失败。',
      nextStep: '按运行编号核对首个失败步骤、退出状态和产物校验结果。' };
  }
  return { area: 'infrastructure', finding: '平台后台任务本轮失败。',
    nextStep: '在后台任务记录中核对上次成功时间和本次失败阶段，确认是否影响后续周期。' };
}

function summarizeEvidence(task: HealingTask) {
  const latest = task.evidence.at(-1);
  const observations = task.evidence.length;
  const facts = ['累计 ' + task.count + ' 次'];
  if (task.related) facts.push(`同一项目近 24 小时内有 ${task.related.branches} 个分支发生同类异常，共 ${task.related.occurrences} 次`);
  if (latest && observations > 1) {
    const span = Math.ceil((latest.at - task.evidence[0].at) / 1000);
    const elapsed = span < 60 ? span + ' 秒' : span < 3600 ? Math.ceil(span / 60) + ' 分钟' : Math.ceil(span / 3600) + ' 小时';
    facts.push('最近 ' + observations + ' 次' + (span === 0 ? '发生在同一秒' : '发生在 ' + elapsed + '内'));
  }
  const commits = new Set(task.evidence.map(event => event.commit).filter(Boolean));
  if (commits.size > 1) facts.push('涉及 ' + commits.size + ' 个提交');
  if (latest?.status) facts.push('HTTP ' + latest.status);
  if (latest?.stop) facts.push(`最近一次确认 ${latest.stop.confirmed} 项，未确认 ${latest.stop.unconfirmed} 项`);
  if (latest?.requestId) facts.push('请求 ' + latest.requestId);
  if (latest?.runId) facts.push('运行 ' + latest.runId);
  if (task.lastSuccessAt && task.lastSuccessAt > task.firstSeenAt) {
    facts.push(task.lastSuccessAt < task.lastSeenAt ? '成功后再次报错' : '后续请求成功，恢复情况待核实');
  }
  return facts.join(' · ');
}

/** Local baseline. No model, filesystem, command executor, network client or mutation tools. */
export const localDiagnosticAgent: DiagnosticAgent = {
  name: 'CDS · 只读规则诊断',
  async diagnose(task, signal) {
    signal.throwIfAborted();
    return { ...finding(task), evidence: summarizeEvidence(task) };
  },
};
