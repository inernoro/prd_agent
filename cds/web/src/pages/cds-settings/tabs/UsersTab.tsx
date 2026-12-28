import { AccountMembersSkeleton } from '@/components/skeletons/SettingsCatalogSkeletons';
import { type FormEvent, useContext, useEffect, useId, useState } from 'react';
import { ArrowRight, Check, CircleUser, Copy, KeyRound, Link2, Search, Shield, UserPlus, UserRound, type LucideIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { copyTextToClipboard } from '@/lib/clipboard';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { consoleAccountIdentity } from '@/lib/consoleIdentity';
import { apiRequest, createLocalUser, inviteLocalUser, listUsers, updateUser, type CdsPublicUser } from '@/lib/api';
import {
  accountLoginMethods, accountViews, actionLabels, actionStateLabels, hasAccountLogin, listAccountActions,
  type AccountAction, type AccountActionEntry, type AccountView, type AvailableAccountLogins,
} from '../accountAccess';
import { EmptyBlock, ErrorBlock, Field, LoadingBlock, MetricTile, Section } from '../components';
import { AccountActionDialog, accountInputClass } from '../components/AccountActionDialog';
import { AccountPermissionMatrix, accountPermissionDescription } from '../components/AccountPermissionMatrix';
import { IdentityRecoveryPanel } from '../components/IdentityRecoveryPanel';
import { RecoveryRequestsPanel } from '../components/RecoveryRequestsPanel';
import { UserProjectAccessDialog, ProjectGrantPicker, emptySelection, saveProjectSelection, type GrantProject } from '../components/UserProjectAccessDialog';
import { SystemPasswordDialog, SystemPasswordPanel } from '../components/SystemPasswordPanel';
import { KeyNotifications, type AccessRequestNotice } from '../components/KeyNotifications';
import { accountRoleLabel } from './MyAccountTab';

interface Props {
  onToast: (message: string) => void;
  durableUsers: boolean;
  availableLogins: AvailableAccountLogins;
  view: AccountView;
  changeView: (view: AccountView, selectedId?: string) => void;
  selectionId?: string;
}

function accountName(user: CdsPublicUser): string {
  return user.username || user.githubLogin || user.name;
}

function accountSource(user: CdsPublicUser, availableLogins: AvailableAccountLogins): string {
  if (user.invitationPending) return '等待激活';
  if (user.authProvider === 'legacy') return '系统账号';
  return accountLoginMethods.filter(([method]) => availableLogins[method] && hasAccountLogin(user, method))
    .map(([, label]) => label).join(' · ');
}

const memberStateLabels = { active: '正常', disabled: '已停用', invited: '等待激活', unavailable: '无可用登录方式' } as const;

function memberState(user: CdsPublicUser, signIn: string): keyof typeof memberStateLabels {
  if (user.status === 'disabled') return 'disabled';
  if (user.invitationPending) return 'invited';
  return signIn ? 'active' : 'unavailable';
}

export function UsersTab(props: Props): JSX.Element {
  const { status, retry } = useContext(ConsoleAuthContext);
  const identity = consoleAccountIdentity(status);
  if (!identity || !status?.user?.id) {
    return <div className="space-y-3"><ErrorBlock message="当前登录身份尚未确认" /><Button onClick={retry}>重新读取当前身份</Button></div>;
  }
  return <AccountManagement key={identity} viewerId={status.user.id}
    owner={status.user.isSystemOwner === true} {...props} />;
}

function AccountManagement({ owner, viewerId, onToast, durableUsers, availableLogins, view, changeView, selectionId }: Props & {
  owner: boolean; viewerId: string;
}): JSX.Element {
  const [users, setUsers] = useState<CdsPublicUser[] | null>(null);
  const [requests, setRequests] = useState<AccountActionEntry[] | null>(null);
  const [readError, setReadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [systemSessions, setSystemSessions] = useState<number | null>(null);
  const [keyHandoffs, setKeyHandoffs] = useState<number | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [selected, setSelected] = useState<CdsPublicUser | null>(null);
  const [grantUser, setGrantUser] = useState<CdsPublicUser | null>(null);
  const [subject, setSubject] = useState<React.ComponentProps<typeof AccountActionDialog>['subject'] | null>(null);
  const [editError, setEditError] = useState('');

  const refresh = () => setAttempt(value => value + 1);
  useEffect(() => { setSubject(null); setSelected(null); setEditError(''); }, [view]);
  useEffect(() => {
    if (view === 'members' && users) setSelected(selectionId ? users.find(user => user.id === selectionId) ?? null : null);
    if (view === 'approvals' && requests) {
      const entry = requests.find(item => item.id === selectionId);
      setSubject(entry ? { entry } : null);
    }
  }, [view, selectionId, users, requests]);
  useEffect(() => {
    const controller = new AbortController();
    const onError = (error: unknown) => {
      if (!controller.signal.aborted) setReadError(error instanceof Error ? error.message : String(error));
    };
    setReadError('');
    if (view === 'members') {
      listUsers(controller.signal).then(result => { if (!controller.signal.aborted) setUsers(result); }).catch(onError);
      listAccountActions(controller.signal).then(result => { if (!controller.signal.aborted) setRequests(result); }).catch(() => {});
      if (owner) {
        apiRequest<{ sessions: unknown[] }>('/api/auth/system-password', { signal: controller.signal })
          .then(result => { if (!controller.signal.aborted) setSystemSessions(result.sessions.length); }).catch(() => {});
        apiRequest<{ requests: AccessRequestNotice[] }>('/api/access-requests?queue=all', { signal: controller.signal })
          .then(result => { if (!controller.signal.aborted) setKeyHandoffs(result.requests.filter(item => item.status === 'pending' && item.notificationAccountId === null).length); }).catch(() => {});
      }
    }
    if (view === 'approvals') {
      listAccountActions(controller.signal).then(result => { if (!controller.signal.aborted) setRequests(result); }).catch(onError);
    }
    return () => controller.abort();
  }, [attempt, view, owner]);

  async function update(user: CdsPublicUser, patch: Parameters<typeof updateUser>[1]): Promise<void> {
    setEditError('');
    try {
      const current = await updateUser(user.id, patch);
      if (current) setSelected(current);
      onToast(patch.role ? '已授予管理员' : patch.externalLoginAllowed !== undefined ? '绑定资格已更新' : '账号已启用');
      refresh();
    } catch (error) {
      setEditError(error instanceof Error ? error.message : String(error));
    }
  }

  const needle = query.trim().toLocaleLowerCase();
  const visibleUsers = users?.map(user => {
    const signIn = accountSource(user, availableLogins);
    return { user, signIn, state: memberState(user, signIn) };
  }).filter(({ user, state }) =>
    (!roleFilter || (user.role === 'owner' ? 'admin' : user.role) === roleFilter) &&
    (!stateFilter || state === stateFilter) &&
    (!needle || [user.username, user.githubLogin, user.name, user.id].some(value => value?.toLocaleLowerCase().includes(needle)))) ?? [];
  const isTarget = selected && selected.id !== viewerId && selected.role !== 'owner';
  const canChange = isTarget && selected.status === 'active';
  const selectedSource = selected ? accountSource(selected, availableLogins) : '';
  const approvals = requests?.filter(entry => entry.status !== 'completed' || entry.requestedVia === 'agent' ||
    entry.requestedByAccountId !== entry.approvedByAccountId || entry.approvedByAccountId === undefined);
  const title = accountViews.find(([value]) => value === view)?.[1];

  return (
    <div className="min-w-0 space-y-5">
      <div className="account-access-view-select">
        <label className="sr-only" htmlFor="account-view">账号与登录视图</label>
        <select id="account-view" className={accountInputClass} value={view} onChange={event => changeView(event.target.value as AccountView)}>
          {accountViews.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      {readError ? (
        <Section title={title ?? '账号与登录'}>
          <ErrorBlock message={readError} /><Button className="mt-3" variant="outline" onClick={refresh}>重新读取</Button>
        </Section>
      ) : null}
      {view === 'members' && !selected && !readError ? (
        <Section title="账号与登录" description="每人一个 CDS 账号，登录方式、项目权限、会话、审计和 Key 通知归到同一个身份。"
          actions={<Button onClick={() => setCreateOpen(true)}><UserPlus />邀请成员</Button>}>
          {users ? (
            <>
              <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
                <MetricTile label="个人账号" value={users.length} detail={`${users.filter(user => user.role === 'admin' || user.role === 'owner').length} 位管理员`} />
                <MetricTile label="待批申请" value={requests ? requests.filter(item => item.status === 'pending').length : '—'} />
                <MetricTile label="待激活" value={users.filter(user => user.invitationPending).length} />
                <MetricTile label="共用系统账号" value={owner && systemSessions !== null ? `${systemSessions} 个会话` : '—'} />
                <MetricTile label="待交接 Key 通知" value={keyHandoffs ?? '—'} />
              </div>
              <div className="rounded-lg border border-border bg-card p-3 sm:p-4">
                <div className="account-member-filter mb-3 flex flex-wrap items-center gap-2">
                  <label className="relative block w-full sm:w-64">
                    <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                    <input aria-label="搜索成员" className={`${accountInputClass} pl-9`} placeholder="搜索账号、姓名或编号"
                      value={query} onChange={event => setQuery(event.target.value)} />
                  </label>
                  <select aria-label="角色筛选" className={`${accountInputClass} w-auto`} value={roleFilter} onChange={event => setRoleFilter(event.target.value)}>
                    <option value="">全部角色</option><option value="admin">管理员</option><option value="member">成员</option>
                  </select>
                  <select aria-label="状态筛选" className={`${accountInputClass} w-auto`} value={stateFilter} onChange={event => setStateFilter(event.target.value)}>
                    <option value="">全部状态</option>
                    {Object.entries(memberStateLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                  <span className="ml-auto text-xs text-muted-foreground">{visibleUsers.length} / {users.length} 个账号</span>
                </div>
                {visibleUsers.length ? (
                <div className="overflow-hidden rounded-lg border border-border">
                  <div className="account-members-grid account-members-head bg-muted/45 pl-3 pr-28 py-2 text-xs text-muted-foreground" aria-hidden="true">
                    <span>账号</span><span>角色</span><span>登录方式</span><span>状态</span><span>最近登录</span><span />
                  </div>
                  <ul className="divide-y divide-border">
                  {visibleUsers.map(({ user, signIn, state }) => (
                    <li key={user.id} className="flex items-center gap-2 pr-3">
                      <button type="button" data-user-card={user.id}
                        className="account-members-grid min-w-0 flex-1 items-center px-3 py-3 text-left text-sm hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        aria-label={`查看 ${accountName(user)} 的账号详情`}
                        onClick={() => { setSelected(user); setEditError(''); changeView('members', user.id); }}>
                        <span className="flex min-w-0 items-center gap-3">
                          <CircleUser className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0"><strong className="block break-words">{user.name || accountName(user)}</strong>
                            <small className="block break-all text-muted-foreground">{accountName(user)}<span className="account-member-mobile"> · {accountRoleLabel(user)}</span></small></span>
                        </span>
                        <span className="account-member-desktop text-muted-foreground">{accountRoleLabel(user)}</span>
                        <span className="account-member-desktop min-w-0 break-words text-muted-foreground">{signIn || '—'}</span>
                        <span className={state === 'active' ? 'text-ok-ink' : 'text-warn-ink'}>
                          {memberStateLabels[state]}
                        </span>
                        <span className="account-member-desktop text-xs text-muted-foreground">{user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : '尚未登录'}</span>
                        <ArrowRight size={15} className="account-member-desktop text-muted-foreground" aria-hidden="true" />
                      </button>
                      <div className="w-20 shrink-0">
                        {user.id !== viewerId && user.role !== 'owner' && (owner || user.canManageAccount) ?
                          <Button variant="outline" size="sm" className="w-full px-1" aria-label={`项目授权 · ${accountName(user)}`}
                            onClick={() => setGrantUser(user)}>项目授权</Button> : null}
                      </div>
                    </li>
                  ))}
                  </ul>
                </div>
              ) : <EmptyBlock title={users.length ? '没有匹配成员' : '还没有成员'} description={users.length ? '调整搜索和筛选条件。' : '邀请成员自行激活一个独立账号。'} />}
              </div>
            </>
          ) : <AccountMembersSkeleton />}
        </Section>
      ) : null}
      {view === 'approvals' && !subject && !readError ? (
        <Section title="待批申请" description={owner ? '逐项核对账号、实际影响及变更原因。执行结果留在原申请。' : '查看你提交的申请及其处理结果。'}
          actions={<Button variant="outline" onClick={refresh}>刷新申请</Button>}>
          {!approvals ? <LoadingBlock label="读取申请" /> : !approvals.length ? (
            <EmptyBlock title="没有账号操作申请" description="管理员和智能体提交的申请会出现在这里。确认结果可在账号审计查看。" />
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {approvals.map(entry => (
                <li key={entry.id}>
                  <button type="button" className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left text-sm hover:bg-muted/50"
                    onClick={() => { setSubject({ entry }); changeView('approvals', entry.id); }}>
                    <span className="break-words"><strong>{actionLabels[entry.action]}</strong> · {entry.targetName}</span>
                    <span className={entry.status === 'pending' ? 'text-warn-ink' : 'text-muted-foreground'}>{actionStateLabels[entry.status]}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Section>
      ) : null}
      {view === 'approvals' && owner && !subject && !readError ? <IdentityRecoveryPanel onToast={onToast} showLegacy={false} /> : null}
      {view === 'recovery' ? (
        <>
          {owner ? <IdentityRecoveryPanel onToast={onToast} /> : null}
          <RecoveryRequestsPanel owner={owner} viewerId={viewerId} selectionId={selectionId} onSelect={id => changeView('recovery', id)} />
        </>
      ) : null}
      {view === 'system' ? <SystemPasswordPanel owner={owner} /> : null}
      {view === 'keys' ? <KeyNotifications owner={owner} /> : null}
      {view === 'matrix' ? <Section title="权限矩阵" description={accountPermissionDescription}><AccountPermissionMatrix /></Section> : null}

      {createOpen ? (
        <CreateMemberDialog owner={owner} durable={durableUsers} onClose={() => setCreateOpen(false)} onCreated={user => {
          onToast(`已创建 ${accountName(user)}`);
          refresh();
        }} />
      ) : null}
      {view === 'members' && selected ? (
        <Section title={selected.name || accountName(selected)}
          description={`${accountName(selected)} · ${accountRoleLabel(selected)} · ${memberStateLabels[memberState(selected, selectedSource)]}`}
          actions={<Button variant="outline" onClick={() => changeView('members')}>返回成员</Button>}>
          <div className="grid gap-4 lg:grid-cols-2">
            <dl className="grid gap-3 rounded-lg border border-border p-4 text-sm">
              <div><dt className="text-muted-foreground">账号编号</dt><dd className="break-all font-mono">{selected.id}</dd></div>
              <div><dt className="text-muted-foreground">可用登录方式</dt><dd>{selectedSource || '无可用登录方式'}</dd></div>
              <div><dt className="text-muted-foreground">新增身份绑定资格</dt><dd>{selected.externalLoginAllowed ? '已开通' : '未开通'}</dd></div>
              <div><dt className="text-muted-foreground">最近登录</dt><dd>{selected.lastLoginAt ? new Date(selected.lastLoginAt).toLocaleString() : '尚未登录'}</dd></div>
            </dl>
            <section className="space-y-3 rounded-lg border border-border p-4">
            <h3 className="font-semibold">账号操作</h3>
            {!selectedSource && selected.status === 'active' ? (
              <p className="text-sm text-muted-foreground">这个成员需要申请身份恢复。<Button variant="link" onClick={() => changeView('recovery')}>查看身份恢复</Button></p>
            ) : null}
            {editError ? <ErrorBlock message={editError} /> : null}
            <div className="flex flex-wrap gap-2">
              {canChange ? <Button variant="outline"
                onClick={() => void update(selected, { externalLoginAllowed: !selected.externalLoginAllowed })}>
                {selected.externalLoginAllowed ? '暂停新增绑定' : '开通绑定资格'}
              </Button> : null}
              {(owner || selected.canManageAccount) && isTarget ? <Button variant="outline" onClick={() => setGrantUser(selected)}>项目授权</Button> : null}
              {owner && canChange && selected.role === 'member' ? (
                <ConfirmAction scopeKey={selected.id} title="授予管理员"
                  description={`${accountName(selected)} 将拥有全部项目、账号、系统设置和主机运维的管理及审批权限。`}
                  confirmLabel="授予管理员" onConfirm={() => update(selected, { role: 'admin' })}
                  trigger={<Button variant="outline">授予管理员</Button>} />
              ) : null}
              {(owner || selected.canManageAccount) && isTarget && selected.status === 'disabled' ? (
                <ConfirmAction scopeKey={selected.id} title="启用账号" description={`恢复 ${accountName(selected)} 的原项目权限。`}
                  confirmLabel="启用账号" onConfirm={() => update(selected, { status: 'active' })}
                  trigger={<Button variant="outline">启用账号</Button>} />
              ) : null}
              {canChange ? ([
                ...(selected.authProvider === 'local' && selected.hasPassword !== false ? ['reset-password'] : []),
                'revoke-sessions', 'disable-user',
                ...(selected.linkedLogins?.github ? ['unlink-github'] : []),
                ...(selected.linkedLogins?.google ? ['unlink-google'] : []),
                ...(owner && selected.role === 'admin' ? ['revoke-admin'] : []),
              ] as AccountAction[]).map(action => (
                <Button key={action} variant="outline" onClick={() => setSubject({ user: selected, action })}>{actionLabels[action]}</Button>
              )) : null}
            </div>
            </section>
          </div>
        </Section>
      ) : null}
      {subject && 'entry' in subject && subject.entry.action === 'rotate-system-password' ? (
        <SystemPasswordDialog key={subject.entry.id} accountName={subject.entry.targetName} initial={subject.entry}
          onClose={() => { setSubject(null); changeView('approvals'); }} onChange={refresh} />
      ) : subject ? <AccountActionDialog key={'entry' in subject ? subject.entry.id : subject.user.id + subject.action}
        subject={subject} owner={owner} viewerId={viewerId}
        inline={view === 'approvals' && 'entry' in subject}
        onClose={() => { setSubject(null); if (view === 'approvals' || !selected) changeView(view); }}
        onChange={entry => {
          if (entry.status === 'completed') {
            onToast('已执行，回执已保存');
          } else if (!owner) onToast('已登记，可在待批申请中回读');
          refresh();
        }} /> : null}
      <UserProjectAccessDialog user={grantUser} onClose={() => setGrantUser(null)} onToast={onToast} />
    </div>
  );
}

function MemberChoice<T extends string>({ label, value, options, onChange, disabled }: {
  label: string; value: T; options: ReadonlyArray<[T, string, LucideIcon]>; onChange: (next: T) => void; disabled: boolean;
}) {
  const name = useId();
  return <fieldset disabled={disabled} className="min-w-0">
    <legend className="mb-1.5 text-xs font-semibold text-muted-foreground">{label}</legend>
    <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
      {options.map(([key, text, Icon]) => (
        <label key={key} className="cursor-pointer">
          <input className="peer sr-only" type="radio" name={name} value={key} checked={key === value} onChange={() => onChange(key)} />
          <span className="flex min-h-11 items-center justify-center gap-1.5 rounded-md text-sm font-medium text-muted-foreground transition-colors hover:text-foreground peer-checked:bg-card peer-checked:text-primary-ink peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-ring sm:min-h-9">
            <Icon aria-hidden className="size-4" />{text}
          </span>
        </label>
      ))}
    </div>
  </fieldset>;
}

function CreateMemberDialog({ owner, durable, onClose, onCreated }: {
  owner: boolean; durable: boolean; onClose: () => void; onCreated: (user: CdsPublicUser) => void;
}): JSX.Element {
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'admin' | 'member'>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [method, setMethod] = useState<'invite' | 'password'>('invite');
  const [invitation, setInvitation] = useState<{ url: string; expiresAt: string } | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'manual'>('idle');

  const [projects, setProjects] = useState<GrantProject[] | null>(null);
  const [selection, setSelection] = useState(emptySelection);
  const [created, setCreated] = useState<CdsPublicUser | null>(null);
  const [pending, setPending] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    setLoadFailed(false);
    void apiRequest<{ projects: GrantProject[] }>('/api/projects?view=grant-picker', { signal: ctrl.signal })
      .then(data => { if (!ctrl.signal.aborted) setProjects(data.projects); })
      .catch(() => { if (!ctrl.signal.aborted) setLoadFailed(true); });
    return () => ctrl.abort();
  }, [loadAttempt]);

  async function copyInvitation(url: string) {
    setCopyState('idle');
    try {
      await copyTextToClipboard(url);
      setCopyState('copied');
    } catch {
      setCopyState('manual');
    }
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || (role === 'member' && !projects)) return;
    setBusy(true);
    setError('');
    const input = { username, name: name || undefined, role, externalLoginAllowed: true };
    let account = created;
    let link = invitation;
    try {
      if (!account) {
        if (method === 'invite') {
          const { user, invitation: issued } = await inviteLocalUser(input);
          account = user;
          link = { url: new URL(issued.path, window.location.origin).href, expiresAt: issued.expiresAt };
          setInvitation(link);
        } else {
          account = await createLocalUser({ ...input, password, temporaryPassword: true });
          setPassword('');
        }
        setCreated(account);
        onCreated(account);
      }
      if (role === 'member' && projects && (pending || selection.projectIds.length || selection.includeFutureProjects)) {
        await saveProjectSelection(account, selection, projects, owner);
      }
      setPending(false);
      if (link) void copyInvitation(link.url);
      else onClose();
    } catch (reason) {
      setPending(Boolean(account));
      setError((account ? '账号已创建，未能确认项目授权。' : '') + (reason instanceof Error ? reason.message : String(reason)));
    } finally { setBusy(false); }
  }

  const ready = invitation && created && !busy && !pending;
  const invite = method === 'invite';
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent frame className={ready ? 'max-w-lg' : 'max-w-2xl'}>
        <DialogHeader className="shrink-0 border-b border-border px-6 py-4 pr-12 text-left">
          <DialogTitle className="flex items-center gap-2">
            {ready ? <Check className="size-5 text-ok-ink" /> : <UserPlus className="size-5 text-primary-ink" />}
            {ready ? '邀请链接已生成' : pending ? '补充项目授权' : '邀请成员'}
          </DialogTitle>
          <DialogDescription>
            {ready ? `仅将链接私发给 ${accountName(created)}，有效至 ${new Date(invitation.expiresAt).toLocaleString()}。`
              : pending && created ? `已创建 ${accountName(created)}，重试只会更新项目授权。`
              : invite ? '成员打开邀请链接后，自行设置登录密码。' : '请私下告知成员初始口令，首次登录时需要更换。'}
          </DialogDescription>
        </DialogHeader>
        {ready ? <>
          <DialogBody className="space-y-4 px-6 py-5">
            <p className="text-sm">{role === 'admin' ? '激活后可管理全部项目、账号和主机运维。'
              : `已授权 ${selection.projectIds.length} 个当前项目${selection.includeFutureProjects ? '，并已开启未来项目自动授权' : ''}。`}</p>
            <Field label="一次性激活链接">
              <div className="flex items-center gap-2">
                <input aria-label="一次性激活链接" className={`${accountInputClass} min-w-0`} readOnly value={invitation.url}
                  onFocus={event => event.target.select()} onClick={event => event.currentTarget.select()} />
                <Button variant="outline" onClick={() => void copyInvitation(invitation.url)}>
                  <Copy />{copyState === 'copied' ? '再次复制' : '复制激活链接'}
                </Button>
              </div>
            </Field>
            <p role="status" className="text-sm">
              {copyState === 'copied' ? <span className="text-ok-ink">邀请链接已复制，可以直接粘贴发送。</span>
                : copyState === 'manual' ? '浏览器未允许自动复制，点击链接可全选后手动复制。' : '正在复制邀请链接…'}
            </p>
          </DialogBody>
          <DialogFooter className="shrink-0 border-t border-border px-6 py-3"><Button onClick={onClose}>完成</Button></DialogFooter>
        </> : (
          <form onSubmit={submit} className="flex min-h-0 flex-col">
            <DialogBody className="space-y-5 px-6 py-5">
              {!durable && <p className="text-xs text-warn-ink">当前实例使用内存存储，重启后新账号会丢失。</p>}
              {!pending && <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="cds-invite-columns col-span-full grid gap-4">
                  <Field label="用户名">
                    <input aria-label="用户名" className={accountInputClass} placeholder="用于登录 CDS" required minLength={3} maxLength={32}
                      value={username} onChange={event => setUsername(event.target.value)} disabled={busy} autoComplete="off" />
                  </Field>
                  <Field label="显示名">
                    <input aria-label="显示名" className={accountInputClass} placeholder="选填" maxLength={100}
                      value={name} onChange={event => setName(event.target.value)} disabled={busy} autoComplete="off" />
                  </Field>
                </div>
                {owner && <MemberChoice label="角色" value={role} onChange={setRole} disabled={busy}
                  options={[['member', '成员', UserRound], ['admin', '管理员', Shield]]} />}
                <MemberChoice label="首次登录" value={method} onChange={setMethod} disabled={busy}
                  options={[['invite', '邀请链接', Link2], ['password', '初始口令', KeyRound]]} />
                {!invite && <div className={owner ? 'col-span-full' : undefined}>
                  <Field label="设置初始口令（至少 8 位）">
                    <input aria-label="设置初始口令" className={accountInputClass} type="password" required minLength={8} maxLength={512}
                      value={password} onChange={event => setPassword(event.target.value)} disabled={busy} autoComplete="new-password" />
                  </Field>
                </div>}
              </div>}
              {pending && invitation && <Field label="一次性激活链接（请先确认授权）">
                <input aria-label="一次性激活链接" className={accountInputClass} readOnly value={invitation.url} onFocus={event => event.target.select()} />
              </Field>}
              <div className="border-t border-border pt-4">
                {role === 'admin' ? <p className="text-sm">管理员可管理全部现有及未来项目、账号、系统设置和主机运维，并处理审批。设备仍需单独授权。</p>
                  : projects ? <ProjectGrantPicker projects={projects} selection={selection} onChange={setSelection} busy={busy} owner={owner} />
                  : loadFailed ? <Button type="button" variant="outline" onClick={() => setLoadAttempt(n => n + 1)}>重新加载授权项目</Button>
                  : <LoadingBlock label="加载授权项目" />}
              </div>
            </DialogBody>
            {error && <div className="px-6 pb-2"><ErrorBlock message={error} /></div>}
            <DialogFooter className="shrink-0 flex-row items-center justify-end gap-2 border-t border-border px-6 py-4 sm:space-x-0">
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
              <Button type="submit" disabled={busy || (role === 'member' && !projects)}>
                {busy ? '正在保存…' : pending ? '重试项目授权' : invite ? <><Copy />创建并复制邀请链接</> : '创建账号'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
