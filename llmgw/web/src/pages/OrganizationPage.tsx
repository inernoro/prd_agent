// 团队与成员（A3 安静精密）：纯平成员表、单层行底线、安静灰字正常态、统一 A3 右侧抽屉。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyRound, Pencil, Plus, RefreshCw, RotateCcw, Save, Trash2, UserPlus, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  createMember,
  createTeam,
  deleteMember,
  deleteTeam,
  deleteTenant,
  updateTeam,
  createTenant,
  getOrganization,
  invalidateMemberSessions,
  setSession,
  switchTenant,
  updateMember,
} from '@/lib/api';
import type { ApiResponse, CreateMemberRequest, OrganizationData, UpdateMemberRequest } from '@/lib/types';
import { useDialogs } from '@/components/ConfirmDialog';
import { useAuth } from '@/lib/auth';
import { invalidateOnboardingCache } from '@/lib/onboarding';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { Button, InlineAlert } from '@/components/ui';
import { DetailsBlock, FormGrid, HelpPopover, Prose, TutorialLink } from '@/components/PageShell';
import { Dot, PageHead, Seg, Tag } from '@/components/a3/kit';
import { InlineRefreshBadge, TableSkeleton } from '@/components/a3/PageSkeleton';
import {
  classifyMemberKind,
  describeMemberAuthSource,
  describeMemberRole,
  memberAvatarText,
  type MemberKind,
} from '@/components/a3/OrganizationMemberHelpers';
import './OrganizationPage.css';
import { useDialogFocus } from '@/lib/useDialogFocus';
import { canUseCapability } from '@/lib/access';
import { canonicalMemberUsername } from '@/lib/organizationIdentity';
import { GAP } from '@/lib/surface';
import { FIELD_INPUT, FIELD_LABEL, HINT_TEXT, MONO_META, SECTION_TITLE } from '@/lib/typography';

async function observedWrite<T>(request: Promise<ApiResponse<T>>): Promise<ApiResponse<T>> { return request.catch(() => ({ success: false, data: null, error: { code: 'NETWORK_ERROR', message: '响应读取中断' } })); }
const ORGANIZATION_REJECTIONS = new Set(['UNAUTHORIZED', 'FORBIDDEN', 'INVALID_TENANT', 'TENANT_ACCESS_DENIED', 'TENANT_CONFLICT', 'TENANT_SCOPE_MISMATCH', 'INTERNAL_TENANT', 'TENANT_NOT_FOUND', 'TENANT_NOT_EMPTY', 'INVALID_TEAM', 'TEAM_CONFLICT', 'TEAM_NOT_FOUND', 'TEAM_IN_USE', 'INVALID_MEMBER', 'DEVELOPER_TEAM_REQUIRED', 'OWNER_REQUIRED', 'MEMBERSHIP_CONFLICT', 'USERNAME_UNAVAILABLE', 'INVALID_PASSWORD', 'MEMBERSHIP_NOT_FOUND', 'SELF_MEMBERSHIP_CHANGE_FORBIDDEN', 'INVALID_ROLE', 'INVALID_STATUS', 'LAST_OWNER', 'SELF_SESSION_INVALIDATION_FORBIDDEN']);
const unknownWrite = (code?: string) => !code || !ORGANIZATION_REJECTIONS.has(code);

type MemberRole = CreateMemberRequest['role'];
type MemberItem = OrganizationData['members'][number];
type TeamItem = OrganizationData['teams'][number];
type PendingOrganizationWrite = { label: string; matches: (data: OrganizationData) => boolean; explain?: (data: OrganizationData) => string | null };

const ROLE_OPTIONS: { value: MemberRole; label: string; detail: string }[] = [
  { value: 'owner', label: 'Owner', detail: '管理租户、成员和全部配置' },
  { value: 'admin', label: 'Admin', detail: '管理成员、路由、密钥、费用和审计' },
  { value: 'developer', label: 'Developer', detail: '管理自己团队的 appCaller 和密钥' },
  { value: 'viewer', label: 'Viewer', detail: '查看请求记录与用量' },
  { value: 'billing', label: 'Billing', detail: '只查看预算与用量' },
];

function roleLabel(role: string) {
  return ROLE_OPTIONS.find((item) => item.value === role)?.label || role;
}

function RoleHelp({ align }: { align?: 'start' | 'end' }) {
  return (
    <HelpPopover label="角色" align={align}>
      <dl>
        {ROLE_OPTIONS.map((role) => (
          <div key={role.value}>
            <dt>{role.label}</dt>
            <dd>{role.detail}</dd>
          </div>
        ))}
      </dl>
    </HelpPopover>
  );
}

type DrawerState = { mode: 'create' } | { mode: 'edit'; member: MemberItem } | null;

export function OrganizationPage() {
  const { tenant: sessionTenant, user, logout } = useAuth();
  const orgCacheKey = `organization:${sessionTenant?.id ?? 'default'}`;
  const [data, setData] = useState<OrganizationData | null>(
    () => readViewCache<OrganizationData>(orgCacheKey)?.value ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [memberSearch, setMemberSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | MemberKind>('all');
  const [pageUnknown, setPageUnknown] = useState(false);
  const pendingWrite = useRef<PendingOrganizationWrite | null>(null);
  const [reading, setReading] = useState(false);
  const readSequence = useRef(0);
  const [teamName, setTeamName] = useState('');
  const [busy, setBusy] = useState(false);
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [tenantDialogOpen, setTenantDialogOpen] = useState(false);

  useEffect(() => { if (!notice) return; const timer = window.setTimeout(() => setNotice(null), 5000); return () => window.clearTimeout(timer); }, [notice]);

  const memberCounts = useMemo(() => {
    const all = data?.members || [];
    const humans = all.filter((m) => classifyMemberKind(m) === 'human').length;
    return { total: all.length, humans, bots: all.length - humans };
  }, [data?.members]);

  const visibleMembers = useMemo(() => {
    const term = memberSearch.trim().toLowerCase();
    return (data?.members || []).filter((member) => {
      if (kindFilter !== 'all' && classifyMemberKind(member) !== kindFilter) return false;
      if (!term) return true;
      return [member.username, member.displayName, member.userId].some((value) => value?.toLowerCase().includes(term));
    });
  }, [data?.members, memberSearch, kindFilter]);

  const currentRole = sessionTenant?.role ?? 'viewer';
  const canManage = canUseCapability(sessionTenant?.role, 'organizationWrite');
  const canCreateTenant = canUseCapability(sessionTenant?.role, 'tenantOwner');
  const { confirm, promptText } = useDialogs();

  const load = useCallback(async () => {
    const seq = ++readSequence.current;
    setReading(true); setError(null);
    const response = await getOrganization().catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '组织信息读取中断，请重试' } }));
    if (seq !== readSequence.current) return;
    setReading(false);
    if (response.success) {
      setData(response.data);
      writeViewCache(orgCacheKey, response.data);
      const pending = pendingWrite.current;
      if (pending && !pending.matches(response.data)) {
        setPageUnknown(true); setError(`${pending.label}仍待核实。${pending.explain?.(response.data) || '当前读取尚未匹配已提交的目标状态，不代表操作未生效，请稍后刷新或联系管理员核对审计，暂不重复提交。'}`);
      } else {
        pendingWrite.current = null; setPageUnknown(false);
        if (pending) setNotice('已读取到与本次提交匹配的当前状态，请核对目标对象。');
      }
    }
    else setError(response.error.message);
  }, [orgCacheKey]);

  useEffect(() => { void load(); }, [load]);

  const beginPageWrite = () => { ++readSequence.current; setReading(false); setBusy(true); setError(null); setNotice(null); };
  const failPageWrite = (writeErr: { code?: string; message?: string }, operation: string, matches: PendingOrganizationWrite['matches']) => {
    if (unknownWrite(writeErr.code)) { pendingWrite.current = { label: operation, matches }; setPageUnknown(true); setError(`${operation}结果未确认，可能已生效。请刷新核对，勿重复提交。${writeErr.message || ''}`); }
    else setError(writeErr.message || `${operation}被拒绝`);
  };

  const renameTeam = async (team: OrganizationData['teams'][number]) => {
    if (!canManage || busy || pageUnknown || reading) return;
    const next = await promptText({ title: `把团队“${team.name}”改成什么名字？`, inputLabel: '新的团队名称', defaultValue: team.name, confirmLabel: '改名' });
    if (next === null) return;
    const name = next.trim();
    if (name.length < 2) { setError('团队名称至少 2 个字符'); return; }
    if (name === team.name) return;
    beginPageWrite();
    const response = await observedWrite(updateTeam(team.id, name));
    setBusy(false);
    if (!response.success) { failPageWrite(response.error, '修改团队', (latest) => latest.teams.some((candidate) => candidate.id === team.id && candidate.name === name)); return; }
    invalidateOnboardingCache(sessionTenant?.id);
    setNotice(`团队已改名为“${name}”`);
    await load();
  };

  const removeTeam = async (team: OrganizationData['teams'][number]) => {
    if (!canManage || busy || pageUnknown || reading) return;
    if (!await confirm({ title: `删除团队“${team.name}”？`, description: '成员、接入密钥、appCaller 只要还引用它就会被拒绝。', tone: 'danger', confirmLabel: '删除' })) return;
    beginPageWrite();
    const response = await observedWrite(deleteTeam(team.id));
    setBusy(false);
    if (!response.success) { failPageWrite(response.error, '删除团队', (latest) => !latest.teams.some((candidate) => candidate.id === team.id)); return; }
    invalidateOnboardingCache(sessionTenant?.id);
    setNotice(`团队“${team.name}”已删除`);
    await load();
  };

  const removeMember = async (member: MemberItem) => {
    if (!canManage || busy || pageUnknown || reading) return;
    const label = member.displayName || member.username || member.userId;
    const typed = await promptText({
      title: `把“${label}”移出本租户？`,
      description: '账号本身保留，租户内的角色与团队归属会消失，无法撤销。',
      inputLabel: '确认请输入成员账号',
      requireExact: member.username || member.userId,
      tone: 'danger',
      confirmLabel: '移出',
    });
    if (typed === null) return;
    if (typed.trim() !== (member.username || member.userId)) { setError('输入的账号不一致，已取消删除'); return; }
    beginPageWrite();
    const response = await observedWrite(deleteMember(member.id));
    setBusy(false);
    if (!response.success) { failPageWrite(response.error, '移出成员', (latest) => !latest.members.some((candidate) => candidate.id === member.id)); return; }
    invalidateOnboardingCache(sessionTenant?.id);
    setNotice(`“${label}”已移出本租户`);
    await load();
  };

  const removeTenant = async () => {
    if (!data?.tenant || !canCreateTenant || busy || pageUnknown || reading) return;
    const typed = await promptText({
      title: `删除租户“${data.tenant.name}”`,
      description: '只有完全清空的租户能删：上游、模型、公开模型、转接上游与路由线路、接入密钥、调用方、其他成员都必须为零。\n删除后当前会话失效，需要重新登录。',
      inputLabel: '确认请输入租户 slug',
      requireExact: data.tenant.slug,
      tone: 'danger',
      confirmLabel: '删除租户',
    });
    if (typed === null) return;
    if (typed.trim() !== data.tenant.slug) { setError('输入的 slug 不一致，已取消删除'); return; }
    beginPageWrite();
    const response = await observedWrite(deleteTenant(data.tenant.id));
    setBusy(false);
    if (!response.success) { failPageWrite(response.error, '删除租户', (latest) => latest.tenant?.id !== data.tenant?.id); return; }
    logout();
  };

  const addTeam = async () => {
    if (!canManage || busy || pageUnknown || reading || teamName.trim().length < 2) return;
    const submittedName = teamName.trim(), previousIds = new Set(data?.teams.map((team) => team.id));
    beginPageWrite();
    const response = await observedWrite(createTeam({ name: submittedName }));
    setBusy(false);
    if (!response.success) {
      failPageWrite(response.error, '创建团队', (latest) => latest.teams.some((team) => team.name === submittedName && !previousIds.has(team.id)));
      return;
    }
    setTeamName('');
    invalidateOnboardingCache(sessionTenant?.id);
    setNotice(`团队“${response.data.name}”已创建`);
    await load();
  };

  const afterMemberChange = async (message: string, pending?: PendingOrganizationWrite) => {
    if (pending) { pendingWrite.current = pending; setPageUnknown(true); }
    setNotice(message);
    setDrawer(null);
    await load();
  };

  return (
    <div className="a3-page lg-org-page" data-a3="organization-page" data-ready={data ? 'true' : undefined}>
      <PageHead
        title="成员与登录授权"
        meta={data ? (
          <>
            <span><b>{data.tenant?.name || '当前租户'}</b></span>
            <span><Tag tone="acc">{roleLabel(currentRole)}</Tag></span>
            <span>真人 <b>{memberCounts.humans}</b></span>
            <span>平台/自动化 <b>{memberCounts.bots}</b></span>
            <span>团队 <b>{data.teams.length}</b></span>
          </>
        ) : <span>管理成员登录来源、角色与团队。</span>}
        actions={(
          <>
            {reading && data ? <InlineRefreshBadge label="正在读取最新组织状态" /> : null}
            <button type="button" className="a3-btn is-ghost" disabled={busy || reading} onClick={() => void load()}>
              <RefreshCw className={reading ? 'a3-ic-sm lg-spin' : 'a3-ic-sm'} aria-hidden="true" />{reading ? '正在读取…' : '刷新'}
            </button>
            {canManage && data ? (
              <button
                type="button"
                className="a3-btn is-primary"
                data-member-primary="true"
                disabled={busy || pageUnknown || reading}
                onClick={() => setDrawer({ mode: 'create' })}
              >
                <UserPlus className="a3-ic-sm" aria-hidden="true" />添加成员
              </button>
            ) : null}
          </>
        )}
      />

      <div className="lg-org-body">
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {pageUnknown ? <div role="status" className="a3-t2 a3-small">以下为上次读取数据，操作结果仍待核对。</div> : null}
        {notice ? <InlineAlert tone="ok">{notice}</InlineAlert> : null}

        {!data ? (
          error
            ? <div role="status" className="a3-t2 a3-small">组织信息未读取，请刷新重试。</div>
            : <TableSkeleton rows={6} columns={5} label="正在加载组织成员" />
        ) : (
          <>
            <section className="lg-org-flat-section" aria-label="成员与登录授权列表">
              <div className="lg-org-toolbar">
                <Seg
                  label="账号类型"
                  testid="org-kind-seg"
                  value={kindFilter}
                  onChange={(v) => setKindFilter(v as 'all' | MemberKind)}
                  items={[
                    { key: 'all', label: '全部', n: memberCounts.total },
                    { key: 'human', label: '真人成员', n: memberCounts.humans },
                    { key: 'bot', label: '平台与自动化账号', n: memberCounts.bots },
                  ]}
                />
                <input
                  className="lg-member-search"
                  aria-label="搜索成员姓名或账号"
                  value={memberSearch}
                  onChange={(event) => setMemberSearch(event.target.value)}
                  placeholder="搜索姓名或登录账号"
                  style={FIELD_INPUT}
                />
                <span className="lg-org-toolbar-end">
                  角色<RoleHelp align="end" />
                </span>
              </div>
              {!visibleMembers.length ? <div role="status" className="lg-org-empty">{memberSearch ? '没有匹配的成员，请更换姓名或账号。' : '当前分类下还没有成员。'}</div> : null}
              <div className="lg-members-desktop a3-table-wrap">
                <table className="a3-table">
                  <colgroup>
                    <col style={{ width: '26%' }} />
                    <col style={{ width: '17%' }} />
                    <col style={{ width: '21%' }} />
                    <col className="a3-col-org-team" style={{ width: '16%' }} />
                    <col style={{ width: '10%' }} />
                    <col style={{ width: '10%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>成员 / 账号</th>
                      <th>登录授权方式</th>
                      <th>权限范围</th>
                      <th className="a3-col-org-team">所属团队</th>
                      <th>状态</th>
                      <th className="a3-r" />
                    </tr>
                  </thead>
                  <tbody>
                    {visibleMembers.map((member) => {
                      const ownerLocked = member.role === 'owner' && currentRole !== 'owner';
                      const selfLocked = Boolean(user?.username && member.username === user.username);
                      const editable = canManage && !ownerLocked && !selfLocked;
                      const kind = classifyMemberKind(member);
                      const authSource = describeMemberAuthSource(member);
                      const roleMeta = describeMemberRole(member.role);
                      const teamNames = member.teamIds
                        .map((teamId) => data.teams.find((team) => team.id === teamId)?.name || '未知团队')
                        .join('、');
                      const openMemberEdit = () => {
                        if (editable && !busy && !pageUnknown && !reading) {
                          setDrawer({ mode: 'edit', member });
                        }
                      };
                      return (
                        <tr
                          key={`${member.id}:${member.version}`}
                          data-testid={`member-row-${member.id}`}
                          className={editable ? `a3-row${drawer?.mode === 'edit' && drawer.member.id === member.id ? ' is-open' : ''}` : undefined}
                          tabIndex={editable ? 0 : undefined}
                          onClick={editable ? openMemberEdit : undefined}
                          onKeyDown={editable ? (event) => {
                            if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                              event.preventDefault();
                              openMemberEdit();
                            }
                          } : undefined}
                        >
                          <td>
                            <div className="lg-member-id-cell">
                              <span className={`lg-member-avatar${kind === 'human' ? ' is-human' : ''}`} aria-hidden="true">
                                {memberAvatarText(member, kind)}
                              </span>
                              <div className="a3-vcell">
                                <span className="lg-member-name-row">
                                  <strong>{member.displayName || member.username || member.userId}</strong>
                                  {selfLocked ? <span className="lg-member-badge is-accent">当前登录</span> : null}
                                  {authSource.tag ? <span className="lg-member-badge">{authSource.tag}</span> : null}
                                </span>
                                <small className="a3-mono">{member.username || '—'}</small>
                              </div>
                            </div>
                          </td>
                          <td>
                            <span className={`lg-auth-pill is-${authSource.tone}`}>{authSource.label}</span>
                          </td>
                          <td>
                            <div className="a3-vcell">
                              <span>{roleMeta.title}</span>
                              <small>{roleMeta.detail}</small>
                            </div>
                          </td>
                          <td className="a3-col-org-team a3-t2">{teamNames || '—'}</td>
                          <td>
                            {member.status === 'active' ? (
                              <span className="a3-t2 a3-small">启用</span>
                            ) : member.status === 'disabled' ? (
                              <span className="a3-st">
                                <Dot tone="off" />
                                <span className="a3-t3 a3-small">已停用</span>
                              </span>
                            ) : (
                              <span className="a3-warn a3-small">{member.status || '未知'}</span>
                            )}
                          </td>
                          <td className="a3-r a3-keep" onClick={(event) => event.stopPropagation()}>
                            {editable ? (
                              <div className="lg-org-row-actions">
                                <button type="button" className="a3-btn is-sm is-ghost" disabled={busy || pageUnknown || reading} onClick={() => setDrawer({ mode: 'edit', member })}>编辑</button>
                                <button type="button" className="a3-btn is-sm is-ghost" disabled={busy || pageUnknown || reading} onClick={() => void removeMember(member)}>移出</button>
                              </div>
                            ) : (
                              selfLocked ? (
                                <Link to="/account" className="a3-link is-accent" title="不能在这里修改自己，管口令请前往账号与安全" style={{ whiteSpace: 'nowrap' }}>
                                  账号安全
                                </Link>
                              ) : (
                                <span style={{ ...HINT_TEXT, whiteSpace: 'nowrap' }}>
                                  {ownerLocked ? '只有 Owner 可以修改 Owner' : '只读'}
                                </span>
                              )
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="lg-members-mobile">
                {visibleMembers.map((member) => {
                  const ownerLocked = member.role === 'owner' && currentRole !== 'owner';
                  const selfLocked = Boolean(user?.username && member.username === user.username);
                  const editable = canManage && !ownerLocked && !selfLocked;
                  const authSource = describeMemberAuthSource(member);
                  const roleMeta = describeMemberRole(member.role);
                  return (
                    <article key={member.id} data-testid={`member-mobile-${member.id}`}>
                      <div className="lg-member-heading">
                        <strong>{member.displayName || member.username || member.userId}</strong>
                        {member.status === 'active' ? (
                          <span className="a3-t2 a3-small">启用</span>
                        ) : member.status === 'disabled' ? (
                          <span className="a3-st a3-small">
                            <Dot tone="off" />
                            <span className="a3-t3">已停用</span>
                          </span>
                        ) : (
                          <span className="a3-warn a3-small">{member.status || '未知'}</span>
                        )}
                      </div>
                      <div className="lg-member-mobile-sub">
                        <span className={`lg-auth-pill is-${authSource.tone}`}>{authSource.label}</span>
                        <span className="a3-mono a3-t3">{member.username || member.userId}</span>
                      </div>
                      <div className="a3-small a3-t2">{roleMeta.title} · {roleMeta.detail}</div>
                      <div className="a3-small a3-t3">团队：{member.teamIds.map((id) => data.teams.find((team) => team.id === id)?.name || '未知团队').join('、') || '未加入团队'}</div>
                      <div className="lg-member-actions">
                        {editable ? (
                          <>
                            <Button size="sm" variant="ghost" disabled={busy || pageUnknown || reading} onClick={() => setDrawer({ mode: 'edit', member })}>编辑成员</Button>
                            <Button size="sm" variant="ghost" disabled={busy || pageUnknown || reading} onClick={() => void removeMember(member)}>移出</Button>
                          </>
                        ) : selfLocked ? (
                          <Link to="/account" title="不能在这里修改自己">账号安全</Link>
                        ) : (
                          <span>{ownerLocked ? '只有 Owner 可以修改 Owner' : '只读'}</span>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>

            <section className="lg-org-flat-section" aria-label="团队分组">
              <div style={cardHeadStyle}>
                <h2 style={SECTION_TITLE}>团队分组</h2>
                <span style={countStyle}>{data.teams.length} 个</span>
              </div>
              {data.teams.length === 0 ? (
                <Prose style={{ marginBottom: GAP.section }}>还没有团队。团队把成员、调用方和接入密钥放进同一工作范围。</Prose>
              ) : (
                <div className="lg-team-list">
                  {data.teams.map((team) => {
                    const chip = <span>{team.name}{team.status !== 'active' ? '（已停用）' : ''}</span>;
                    if (!canManage) return <span key={team.id}>{chip}</span>;
                    return (
                      <span key={team.id} className="lg-team-item">
                        <button
                          type="button"
                          aria-label={`重命名团队 ${team.name}`}
                          title="点击重命名"
                          disabled={busy || pageUnknown || reading}
                          onClick={() => void renameTeam(team)}
                          className="lg-team-rename"
                        >
                          {chip}<Pencil size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={`删除团队 ${team.name}`}
                          title="删除团队"
                          disabled={busy || pageUnknown || reading}
                          onClick={() => void removeTeam(team)}
                          style={{ border: 'none', background: 'none', padding: 4, minWidth: 32, minHeight: 32, cursor: 'pointer', lineHeight: 0, color: 'var(--text-muted)' }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
              {canManage ? (
                <FormGrid>
                  <label style={FIELD_LABEL}>
                    <span>团队名称</span>
                    <input disabled={busy || pageUnknown || reading} value={teamName} onChange={(event) => setTeamName(event.target.value)} placeholder="客服组" style={FIELD_INPUT} />
                  </label>
                  <Button size="sm" disabled={busy || pageUnknown || reading || teamName.trim().length < 2} onClick={() => void addTeam()}>创建团队</Button>
                </FormGrid>
              ) : null}
            </section>

            {canCreateTenant ? (
              <DetailsBlock title="租户管理">
                <code style={MONO_META}>{data.tenant?.id}</code>
                <div style={{ display: 'flex', gap: GAP.normal, flexWrap: 'wrap', marginTop: GAP.normal }}>
                  <Button size="sm" variant="secondary" disabled={busy || pageUnknown || reading} onClick={() => setTenantDialogOpen(true)}><Plus size={14} />新建租户</Button>
                  {data.tenant ? <Button size="sm" variant="ghost" disabled={busy || pageUnknown || reading} onClick={() => void removeTenant()}><Trash2 size={14} />删除租户</Button> : null}
                </div>
              </DetailsBlock>
            ) : null}
            <DetailsBlock title="工作原理：租户、团队、角色的边界">
              <Prose>
                租户是数据、预算、密钥和审计的隔离边界，由服务端登录会话确定，请求体和自定义 tenantId header 都改不了它。
                租户级总限制与 appCaller、接入密钥的细粒度限制同时生效，任一层触顶都会拒绝请求。
              </Prose>
              <TutorialLink chapter="team-01-tenants-roles-and-audit">查看教程：租户、团队、角色权限与审计</TutorialLink>
            </DetailsBlock>
          </>
        )}
      </div>

      {drawer && data ? (
        <MemberDrawer
          mode={drawer.mode}
          member={drawer.mode === 'edit' ? drawer.member : undefined}
          teams={data.teams}
          tenantSlug={data.tenant?.slug}
          currentRole={currentRole}
          existingMemberIds={data.members.map((item) => item.id)}
          onClose={() => setDrawer(null)}
          onDone={afterMemberChange}
        />
      ) : null}

      {tenantDialogOpen ? (
        <TenantDialog onClose={() => setTenantDialogOpen(false)} />
      ) : null}
    </div>
  );
}

/** 成员抽屉：统一 A3 右侧抽屉结构（.a3-drawer + .a3-dr-foot gap: 8px），失败信息留在抽屉内。 */
function MemberDrawer({ mode, member, teams, tenantSlug, currentRole, existingMemberIds, onClose, onDone }: {
  mode: 'create' | 'edit';
  member?: MemberItem;
  teams: TeamItem[];
  tenantSlug?: string;
  currentRole: string;
  existingMemberIds: string[];
  onClose: () => void;
  onDone: (message: string, pending?: PendingOrganizationWrite) => Promise<void>;
}) {
  const [resultUnknown, setResultUnknown] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [memberInitialPassword, setMemberInitialPassword] = useState('');
  const [memberRole, setMemberRole] = useState<MemberRole>((member?.role as MemberRole) ?? 'viewer');
  const [status, setStatus] = useState<'active' | 'disabled'>(member?.status === 'disabled' ? 'disabled' : 'active');
  const { confirm } = useDialogs();
  const [memberTeamIds, setMemberTeamIds] = useState<string[]>(member?.teamIds ?? []);
  const [busy, setBusy] = useState(false);

  const dialogRef = useRef<HTMLElement>(null);
  const submittedState = useRef<PendingOrganizationWrite | null>(null);
  const closeDrawer = () => { if (resultUnknown) void onDone('成员操作结果未确认，请核对列表中的账号、角色和团队。', submittedState.current || { label: '成员操作', matches: () => false }); else onClose(); };
  useDialogFocus(dialogRef, closeDrawer, busy, '[data-member-primary]');
  const failWrite = (writeErr: { code?: string; message?: string }) => {
    if (unknownWrite(writeErr.code)) { setResultUnknown(true); setFailure('操作结果未确认，可能已生效。已保留本次输入，请返回列表核对，勿重复提交。'); }
    else setFailure(writeErr.message || '操作被拒绝');
  };

  const isCreate = mode === 'create';
  const selected = memberTeamIds;
  const who = member ? (member.displayName || member.username || member.userId) : '';
  const selectedDisabledTeams = memberTeamIds.filter((teamId) => teams.some((team) => team.id === teamId && team.status !== 'active'));
  const missingDeveloperTeam = memberRole === 'developer' && memberTeamIds.length === 0;
  const usernameOk = canonicalMemberUsername(tenantSlug, username) !== null;
  const blocked = busy || resultUnknown
    || missingDeveloperTeam
    || (isCreate ? (!usernameOk || memberInitialPassword.length < 12) : selectedDisabledTeams.length > 0);

  const toggleTeam = (teamId: string) => setMemberTeamIds((current) =>
    current.includes(teamId) ? current.filter((id) => id !== teamId) : [...current, teamId]);

  const submit = async () => {
    if (busy || resultUnknown) return;
    setBusy(true);
    setFailure(null);
    if (isCreate) {
      const submittedUsername = canonicalMemberUsername(tenantSlug, username);
      const submittedTeams = [...memberTeamIds], submittedRole = memberRole, previousIds = new Set(existingMemberIds);
      submittedState.current = { label: '创建成员', matches: (latest) => latest.members.some((item) => !previousIds.has(item.id) && item.username === submittedUsername && item.role === submittedRole && sameTeams(item.teamIds, submittedTeams)), explain: (latest) => latest.members.some((item) => previousIds.has(item.id) && item.username === submittedUsername) ? '当前已有同名成员，列表不能确认本次初始口令或幂等回执。请核对审计及成员本人，勿再次创建。' : null };
      const response = await observedWrite(createMember({
        username: username.trim(),
        displayName: displayName.trim() || undefined,
        initialPassword: memberInitialPassword || undefined,
        role: memberRole,
        teamIds: memberTeamIds,
      }));
      setBusy(false);
      if (!response.success) { failWrite(response.error); return; }
      invalidateOnboardingCache();
      await onDone(response.data.idempotentReplay
        ? '该成员已存在，现有成员关系保持不变'
        : `新成员账号 ${response.data.username} 已创建；首次登录时必须设置自己的密码`);
      return;
    }
    if (!member) return;
    const request: UpdateMemberRequest = { expectedVersion: member.version, role: memberRole, status, teamIds: memberTeamIds };
    submittedState.current = { label: '编辑成员', matches: (latest) => latest.members.some((item) => item.id === member.id && item.version > member.version && item.role === request.role && item.status === request.status && sameTeams(item.teamIds, request.teamIds || [])) };
    const response = await observedWrite(updateMember(member.id, request));
    setBusy(false);
    if (!response.success) { failWrite(response.error); return; }
    invalidateOnboardingCache();
    await onDone(`成员“${who}”已更新`);
  };

  const invalidate = async () => {
    if (!member || busy || resultUnknown) return;
    if (!await confirm({ title: `让“${who}”的现有登录立即失效？`, description: '该成员需要重新登录。', tone: 'danger', confirmLabel: '强制重新登录' })) return;
    setBusy(true);
    setFailure(null);
    submittedState.current = { label: '强制重新登录', matches: (latest) => latest.members.some((item) => item.id === member.id && item.version > member.version) };
    const response = await observedWrite(invalidateMemberSessions(member.id));
    setBusy(false);
    if (!response.success) { failWrite(response.error); return; }
    await onDone(`成员“${who}”需要重新登录`);
  };

  return createPortal(
    <>
      <div className="a3-scrim" onClick={() => { if (!busy) closeDrawer(); }} />
      <aside ref={dialogRef} tabIndex={-1} className="a3-drawer" role="dialog" aria-modal="true" aria-label={isCreate ? '添加成员' : `编辑成员 ${who}`} data-a3="member-drawer">
        <div className="a3-dr-head">
          <div className="lg-drawer-grip" aria-hidden="true"><span /></div>
          <div className="a3-dr-row1">
            <span className="lg-org-drawer-icon" aria-hidden="true">{isCreate ? <UserPlus size={15} /> : <Save size={15} />}</span>
            <h2>{isCreate ? '新成员账号' : who}</h2>
            <button type="button" className="a3-iconbtn is-sm" aria-label="关闭" disabled={busy} onClick={closeDrawer}><X className="a3-ic" /></button>
          </div>
          <div className="a3-idline"><span>{isCreate ? '添加成员' : '编辑成员范围与权限'}</span></div>
        </div>

        <div className="a3-dr-body" data-testid={isCreate ? 'member-create' : undefined}>
          <div className="lg-org-drawer-form">
            {failure ? <InlineAlert tone="error">{failure}</InlineAlert> : null}
            {resultUnknown ? <Button variant="ghost" onClick={closeDrawer}>返回列表核对</Button> : null}
            <fieldset disabled={busy || resultUnknown} style={{ margin: 0, padding: 0, border: 0, minWidth: 0, display: 'grid', gap: GAP.section }}>
              {isCreate ? (
                <>
                  <label style={FIELD_LABEL}>
                    <span>
                      账号短名
                      <HelpPopover label="账号短名">
                        填 3-48 位小写短名。系统会保存为 <code>{tenantSlug || '租户'}.短名</code>，其他租户不能抢占或冒用。
                        已有其他租户账号的人只能通过本人确认的邀请流程加入。
                      </HelpPopover>
                    </span>
                    <input value={username} onChange={(event) => setUsername(event.target.value.toLowerCase())} placeholder="viewer" autoComplete="off" style={FIELD_INPUT} />
                  </label>
                  <label style={FIELD_LABEL}>
                    <span>显示名称（可选）</span>
                    <input value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder="教程观察员" style={FIELD_INPUT} />
                  </label>
                  <label style={FIELD_LABEL}>
                    <span>初始密码</span>
                    <input type="password" value={memberInitialPassword} onChange={(event) => setMemberInitialPassword(event.target.value)} placeholder="至少 12 位，不会再回显" autoComplete="new-password" style={FIELD_INPUT} />
                  </label>
                </>
              ) : null}

              <label style={FIELD_LABEL}>
                <span>角色<RoleHelp /></span>
                <select value={memberRole} onChange={(event) => setMemberRole(event.target.value as MemberRole)} style={FIELD_INPUT}>
                  {ROLE_OPTIONS.filter((item) => currentRole === 'owner' || item.value !== 'owner').map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </select>
              </label>

              {!isCreate ? (
                <label style={FIELD_LABEL}>
                  <span>状态</span>
                  <select value={status} onChange={(event) => setStatus(event.target.value as 'active' | 'disabled')} style={FIELD_INPUT}>
                    <option value="active">启用</option>
                    <option value="disabled">停用</option>
                  </select>
                </label>
              ) : null}

              <fieldset style={fieldsetStyle}>
                <legend>所属团队</legend>
                {teams.length === 0 ? (
                  <span style={HINT_TEXT}>还没有团队。Owner、Admin、Viewer 和 Billing 可以不选团队。</span>
                ) : (
                  <div style={{ display: 'flex', gap: GAP.section, flexWrap: 'wrap' }}>
                    {teams.filter((team) => team.status === 'active' || selected.includes(team.id)).map((team) => (
                      <label key={team.id} style={checkStyle}>
                        <input type="checkbox" checked={memberTeamIds.includes(team.id)} onChange={() => toggleTeam(team.id)} />
                        {team.name}{team.status !== 'active' ? '（已停用，请取消）' : ''}
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>

              {missingDeveloperTeam ? <InlineAlert tone="error">Developer 至少要选择一个团队，否则登录后无法管理 appCaller 和接入密钥。</InlineAlert> : null}
              {selectedDisabledTeams.length > 0 ? <InlineAlert tone="error">成员仍关联已停用团队，请先取消这些团队再保存。</InlineAlert> : null}
            </fieldset>
          </div>
        </div>

        <div className="a3-dr-foot">
          {!isCreate ? (
            <button type="button" className="a3-btn is-ghost" disabled={busy || resultUnknown} onClick={() => void invalidate()}>
              <RotateCcw className="a3-ic-sm" aria-hidden="true" />强制重新登录
            </button>
          ) : null}
          <span className="a3-sp" />
          <button type="button" className="a3-btn is-primary" disabled={blocked} onClick={() => void submit()}>
            {isCreate ? <UserPlus className="a3-ic-sm" aria-hidden="true" /> : <Save className="a3-ic-sm" aria-hidden="true" />}
            {busy ? '正在提交…' : isCreate ? '创建成员账号' : '保存成员范围'}
          </button>
        </div>
      </aside>
    </>,
    document.body,
  );
}

/** 新建租户抽屉：统一 A3 右侧抽屉，失败信息留在抽屉内。 */
function TenantDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [busy, setBusy] = useState(false);
  const [resultUnknown, setResultUnknown] = useState(false);
  const [createdTenantId, setCreatedTenantId] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const dialogRef = useRef<HTMLElement>(null);
  useDialogFocus(dialogRef, onClose, busy);

  const submit = async () => {
    if (busy || resultUnknown) return;
    setBusy(true); setFailure(null);
    let targetId = createdTenantId;
    if (!targetId) {
      const created = await observedWrite(createTenant({ name: name.trim(), slug: slug.trim().toLowerCase() }));
      if (!created.success) {
        setBusy(false);
        if (unknownWrite(created.error.code)) { setResultUnknown(true); setFailure('创建结果未确认，可能已生效。请重新加载控制台，在组织切换器中核对，勿重复创建。'); }
        else setFailure(created.error.message);
        return;
      }
      targetId = created.data.id; setCreatedTenantId(targetId);
    }
    const switched = await observedWrite(switchTenant(targetId));
    setBusy(false);
    if (!switched.success) { setFailure('租户已创建，但切换未完成。' + switched.error.message); return; }
    setSession(switched.data); window.location.reload();
  };

  return createPortal(
    <>
      <div className="a3-scrim" onClick={() => { if (!busy) onClose(); }} />
      <aside ref={dialogRef} tabIndex={-1} className="a3-drawer" role="dialog" aria-modal="true" aria-label="新建租户" data-a3="tenant-drawer">
        <div className="a3-dr-head">
          <div className="lg-drawer-grip" aria-hidden="true"><span /></div>
          <div className="a3-dr-row1">
            <span className="lg-org-drawer-icon" aria-hidden="true"><KeyRound size={15} /></span>
            <h2>新建租户</h2>
            <button type="button" className="a3-iconbtn is-sm" aria-label="关闭" disabled={busy} onClick={onClose}><X className="a3-ic" /></button>
          </div>
          <div className="a3-idline"><span>独立的数据与预算边界</span></div>
        </div>
        <div className="a3-dr-body">
          <div className="lg-org-drawer-form">
            {failure ? <InlineAlert tone="error">{failure}</InlineAlert> : null}
            <Prose>新租户有独立的数据、预算、密钥和审计。创建后你会成为 Owner 并自动切换过去。</Prose>
            {resultUnknown ? <Button variant="ghost" onClick={() => window.location.reload()}>重新加载核对租户</Button> : null}
            <fieldset disabled={busy || resultUnknown || !!createdTenantId} style={{ margin: 0, padding: 0, border: 0, minWidth: 0, display: 'grid', gap: GAP.section }}>
              <label style={FIELD_LABEL}>
                <span>租户名称</span>
                <input value={name} onChange={(event) => setName(event.target.value)} placeholder="教程咖啡店" style={FIELD_INPUT} />
              </label>
              <label style={FIELD_LABEL}>
                <span>Slug</span>
                <input value={slug} onChange={(event) => setSlug(event.target.value)} placeholder="tutorial-coffee" style={FIELD_INPUT} />
              </label>
            </fieldset>
          </div>
        </div>
        <div className="a3-dr-foot">
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="a3-btn is-primary" disabled={busy || resultUnknown || name.trim().length < 2 || slug.trim().length < 2} onClick={() => void submit()}>
            <Plus className="a3-ic-sm" aria-hidden="true" />{busy ? '正在提交…' : createdTenantId ? '切换到已创建租户' : '创建并切换'}
          </button>
        </div>
      </aside>
    </>,
    document.body,
  );
}

const cardHeadStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: GAP.section,
  flexWrap: 'wrap',
  marginBottom: GAP.normal,
};
const countStyle: React.CSSProperties = { color: 'var(--text-muted)', fontSize: 'var(--fs-secondary)' };
const fieldsetStyle: React.CSSProperties = {
  margin: 0,
  padding: 10,
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm)',
  color: 'var(--text-muted)',
  fontSize: 'var(--fs-secondary)',
};
const checkStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: GAP.tight,
  color: 'var(--text-secondary)',
  fontSize: 'var(--fs-body)',
};

function sameTeams(actual: string[], expected: string[]) { return actual.length === expected.length && expected.every((id) => actual.includes(id)); }
