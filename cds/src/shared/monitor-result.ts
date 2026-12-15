/** 由业务声明，展示为纯文本。历史统计只证明窗口内发生过，不能推断连续中断。 */
export interface MonitorGuidance {
  target: string;
  issue: string;
  impact: string;
  action: string;
  windowSeconds?: number;
  readingLabel?: string;
}

export type ResultState = 'waiting' | 'watch' | 'failed' | 'backup' | 'verifying' | 'recovered' | 'delivered';
export type ResultBlock = 'overdue' | 'payment' | 'billing' | 'quota' | 'rate_block';
export interface ResultReading {
  id: string;
  projectId: string;
  environment: 'staging' | 'preview';
  name: string;
  priority: 'key' | 'routine';
  state: ResultState;
  checkedAt: number;
  nextAt: number;
  lastAt?: number;
  lastSuccessAt?: number;
  /** 仅保留去重后的最终交付。旧快照没有这段记录。 */
  recent?: { at: number; outcome: 'delivered' | 'failed'; route: 'primary' | 'backup' | 'business'; code?: number }[];
  consecutive: number;
  businessOnly?: boolean;
  block?: ResultBlock;
  code?: number;
  reason?: ResultReason;
  gap?: string;
  guidance?: MonitorGuidance;
  event?: { id: string; at: number; state: 'failed' | 'recovered'; title: string; hasDetail?: boolean };
}

export function resultTitle(row: ResultReading): string {
  const name = row.name;
  switch (row.state) {
    case 'waiting': return row.gap ? `${name}暂时没有可核实的结果` : `${name}还没有收到最终结果`;
    case 'watch': return `${name}最近一次未完成`;
    case 'delivered': return `${name}最近一次成功`;
    case 'backup': return `${name}已由备用线路完成，原线路仍待验证`;
    case 'verifying': return `${name}已成功一次，等待再次确认恢复`;
    case 'recovered': return row.businessOnly ? `${name}已恢复，连续两笔任务完成` : `${name}已恢复，原线路连续两次成功`;
    case 'failed':
      if (row.block === 'overdue') return `${name}因账户欠费被拒绝`;
      if (row.block === 'payment') return `${name}因账单限制被拒绝`;
      if (row.block === 'billing') return `${name}因余额不足被拒绝`;
      if (row.block === 'quota') return `${name}因额度用尽被拒绝`;
      if (row.block === 'rate_block') return `${name}被限流，任务无法继续`;
      return row.consecutive < 3 ? `${name}再次未完成，问题尚未解决` : `${name}连续 ${row.consecutive} 次失败`;
  }
}

/** 只接收业务确认过的分类，禁止把原始错误、请求内容或人员标识写入快照。 */
export const resultReasons = ['generation_timeout', 'generation_unavailable', 'request_limit', 'invalid_input', 'upstream_timeout', 'upstream_unavailable', 'auth_rejected', 'policy_rejected'] as const;
export type ResultReason = typeof resultReasons[number];
export interface ResultImpact {
  requests: number;
  users: number;
  anonymous: number;
  limited?: boolean;
}
export interface ResultSnapshot {
  id: string;
  title: string;
  at: number; // 触发提醒的采集时间
  resultAt: number;
  code?: number;
  block?: ResultBlock;
  reason?: ResultReason;
  impact: ResultImpact;
}
export interface ResultIncident {
  taskId: string;
  projectId: string;
  environment: ResultReading['environment'];
  priority: ResultReading['priority'];
  name: string;
  guidance?: MonitorGuidance;
  startedAt: number;
  failure: ResultSnapshot;
  recovery?: ResultSnapshot;
  impact: ResultImpact;
  lastFailure: { at: number; code?: number; block?: ResultBlock; reason?: ResultReason };
}

export function resultEventPath(id: string) {
  return '/status?resultEvent=' + encodeURIComponent(id);
}

/** 502 只能说明网关没有拿到有效响应。原因说明必须与本笔证据相符。 */
export function resultReason(sample: Pick<ResultSnapshot, 'block' | 'reason' | 'code'>): string {
  if (sample.block === 'overdue') return '上游账户欠费';
  if (sample.block === 'payment') return '上游账单或费用限制阻止了生成';
  if (sample.reason === 'generation_timeout') return '图片生成超过规定时间';
  if (sample.reason === 'generation_unavailable') return '图片生成服务暂时无法接单';
  if (sample.reason === 'request_limit') return '任务触发了请求限制';
  if (sample.reason === 'invalid_input') return '任务参数未通过校验';
  if (sample.block === 'billing') return '账户余额不足，请求被拒绝';
  if (sample.block === 'quota') return '可用额度已用尽';
  if (sample.block === 'rate_block') return '限流规则已阻止任务继续执行';
  if (sample.reason === 'upstream_timeout') return '上游服务未在规定时间内响应';
  if (sample.reason === 'upstream_unavailable') return '上游服务拒绝或无法接收请求';
  if (sample.reason === 'auth_rejected') return '服务拒绝了本次身份验证';
  if (sample.reason === 'policy_rejected') return '请求被业务规则拦截';
  if (sample.code === 502) return '网关没有收到有效的上游响应，具体原因待核实';
  if (sample.code === 429) return '请求被限流，具体限制条件待核实';
  if (sample.code === 504) return '网关等待上游服务响应超时';
  if (sample.code) return `服务返回 HTTP ${sample.code}，尚未提供进一步说明`;
  return '业务已确认交付失败，尚未提供具体原因';
}

export function resultAction(sample: Pick<ResultSnapshot, 'block' | 'reason' | 'code'>, guidance?: MonitorGuidance) {
  if (sample.block === 'overdue') return '请管理员补缴费用或切换可用线路，再重试。';
  if (sample.block === 'payment') return '请管理员核对账单和费用上限，解除限制后再试。';
  if (sample.reason === 'request_limit') return '核对单次生成张数和请求频率后再试。';
  if (sample.reason === 'invalid_input') return '核对生成参数后重新提交任务。';
  if (sample.block === 'billing') return '先补足余额，再重试失败的任务。';
  if (sample.block === 'quota') return '先增加可用额度，或等额度重置后再试。';
  if (sample.block === 'rate_block') return '核对限流规则，解除限制后再试。';
  if (sample.reason === 'auth_rejected') return '核对调用凭据的有效期和授权范围。';
  if (sample.reason === 'policy_rejected') return '核对被拦截的任务是否符合业务规则。';
  if (guidance) return guidance.action;
  if (sample.code === 429) return '核对请求频率和剩余额度，等限流解除后再试。';
  if (sample.code === 502 || sample.code === 504 || sample.reason === 'upstream_timeout') return '按失败时间核对网关和上游日志，确认服务恢复后再补发。';
  return '按失败时间核对业务记录，先确认哪些任务需要补发。';
}
