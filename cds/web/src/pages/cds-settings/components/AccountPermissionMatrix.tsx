export const accountPermissionDescription = '系统管理员可管理全部项目、账号和主机运维，审批时需逐项核对请求。项目授权只对指定项目生效。';

const permissionRows = [
  ['访问项目功能', '全部现有及未来项目', '获授权的项目', '按凭证范围'],
  ['创建成员、授予管理员', '可执行', '—', '—'],
  ['分配项目', '可分配当前项目或自动授权未来项目', '—', '—'],
  ['系统设置和主机运维', '可管理和审批', '—', '仅按授权申请'],
  ['停用无在线会话的成员、恢复账号', '执行并留档', '—', '—'],
  ['重置他人口令、停用在线账号、退出会话', '逐次确认', '—', '授权设备仅在项目内提案'],
  ['撤销管理员', '逐次确认', '—', '—'],
  ['修改本人口令', '个人账号可用', '可执行', '—'],
  ['账号审计', '全部', '本人', '仅回读本设备提案'],
] as const;

export function AccountPermissionMatrix(): JSX.Element {
  const columns = ['管理员', '成员', '智能体'];
  return <ul className="grid gap-3 lg:grid-cols-3">
    {columns.map((column, index) => <li className="min-w-0 rounded-lg border border-border bg-card p-4" key={column}>
      <h3 className="mb-2 font-semibold">{column}</h3>
      <dl className="divide-y divide-border text-sm">{permissionRows.map(([action, ...scope]) => <div className="py-2" key={action}>
        <dt className="text-muted-foreground">{action}</dt><dd className="font-medium">{scope[index]}</dd>
      </div>)}</dl>
    </li>)}
  </ul>;
}
