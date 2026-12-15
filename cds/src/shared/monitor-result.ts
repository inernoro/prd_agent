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
export type ResultBlock = 'billing' | 'quota' | 'rate_block';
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
  recent?: { at: number; outcome: 'delivered' | 'failed'; route: 'primary' | 'backup'; code?: number }[];
  consecutive: number;
  block?: ResultBlock;
  code?: number;
  gap?: string;
  guidance?: MonitorGuidance;
  event?: { id: string; at: number; state: 'failed' | 'recovered'; title: string };
}

export function resultTitle(row: ResultReading): string {
  const name = row.name;
  switch (row.state) {
    case 'waiting': return row.gap ? `${name}暂时没有可核实的结果` : `${name}还没有收到最终结果`;
    case 'watch': return `${name}最近一次未完成`;
    case 'delivered': return `${name}最近一次成功`;
    case 'backup': return `${name}已由备用线路完成，原线路仍待验证`;
    case 'verifying': return `${name}已成功一次，等待再次确认恢复`;
    case 'recovered': return `${name}已恢复，原线路连续两次成功`;
    case 'failed':
      if (row.block === 'billing') return `${name}因余额不足被拒绝`;
      if (row.block === 'quota') return `${name}因额度用尽被拒绝`;
      if (row.block === 'rate_block') return `${name}被限流，任务无法继续`;
      return row.consecutive < 3 ? `${name}再次未完成，问题尚未解决` : `${name}连续 ${row.consecutive} 次失败`;
  }
}
