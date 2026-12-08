/* 演示数据：全部虚构，不写真实姓名、邮箱、地址和密钥 */
export type Sample = { id: string; title: string; kind: 'report' | 'plan' | 'note'; owner: string; updated: string; count: number; state: 'done' | 'running' | 'failed' };

export const KIND_LABELS: Record<Sample['kind'], string> = { report: '报告', plan: '方案', note: '纪要' };
export const STATE_LABELS: Record<Sample['state'], string> = { done: '已完成', running: '生成中', failed: '失败' };

export const SAMPLES: Sample[] = [
  { id: 's1', title: '第三季度门店巡检结论', kind: 'report', owner: '示例成员甲', updated: '10 分钟前', count: 24, state: 'done' },
  { id: 's2', title: '会员积分规则调整方案', kind: 'plan', owner: '示例成员乙', updated: '1 小时前', count: 8, state: 'running' },
  { id: 's3', title: '双周例会纪要', kind: 'note', owner: '示例成员甲', updated: '昨天', count: 3, state: 'done' },
  { id: 's4', title: '导购培训资料梳理', kind: 'plan', owner: '示例成员丙', updated: '昨天', count: 12, state: 'failed' },
  { id: 's5', title: '新品上架流程复盘', kind: 'report', owner: '示例成员乙', updated: '3 天前', count: 17, state: 'done' },
  { id: 's6', title: '售后问题分类说明', kind: 'note', owner: '示例成员丙', updated: '5 天前', count: 6, state: 'done' },
];
