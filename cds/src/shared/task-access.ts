/** Only server-resolved facts are shown on task approvals. No uploaded SQL or runtime credentials. */
export type TaskTarget =
  | { kind: 'preview-logs'; branchId: string; profileId: string }
  | { kind: 'table-read'; branchId: string; resourceId: string; database: string; table: string; minutes: 5 | 15 | 30 }
  | { kind: 'design-feedback'; designId: string; version: number };

export interface TaskView {
  target: TaskTarget;
  label: string;
  validUntil?: number;
}

export function taskSummary({ target, label }: TaskView): string {
  switch (target.kind) {
    case 'preview-logs': return label + ' · ' + target.profileId + ' 日志';
    case 'table-read': return label + ' · ' + target.database + ' · ' + target.table;
    case 'design-feedback': return '《' + label + '》V' + target.version + ' 反馈';
  }
}
