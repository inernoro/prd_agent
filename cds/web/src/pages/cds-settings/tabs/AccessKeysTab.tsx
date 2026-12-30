import { AGENT_KEY_ROW_GRID, AgentKeyListSkeleton } from '@/components/skeletons/SettingsCatalogSkeletons';
/**
 * CDS 系统设置 · Agent Key（2026-11-25，Agent Key 管理一期）。
 *
 * 一页两件事：找到已有 Key 并管理它（列表是主体，默认只放还能用的），给 Agent 新的访问权
 * （右上角唯一主按钮，弹窗里可以自己签发，也可以让 Agent 申请）。
 * 项目卡片的「Agent Key」也进到这里，只是带上 ?project= 筛选，签发时默认选中该项目。
 *
 * 列表来自 GET /api/global-agent-keys/catalog：签发来源与当前状态由服务端判定（与鉴权
 * 同一判据），这里不再自己用 revokedAt 推「有效」。「这把 Key 能做什么」统一由
 * describeAgentKey 生成，签发预览、回执、列表详情三处同源。
 *
 * 签发结果未知、明文只显示一次、吊销结果未知这三类保护沿用原实现：结果不明时不允许
 * 重复提交，必须先重新读取核对。
 */
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bot, ChevronDown, CircleHelp, Copy, KeyRound, Loader2, Plus, RefreshCw, ShieldCheck, UserRound } from 'lucide-react';

import { useSettingsSessionOwner, useSettingsSessionState } from '../useSettingsSessionState';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { AGENT_APPROVAL_POLICY, agentApprovalPrompt } from '../../../../../src/shared/agent-approval-policy';
import { ErrorBlock } from '@/pages/cds-settings/components';
import { apiRequest, ApiError } from '@/lib/api';
import type { ProjectAgentKeyPermissions } from '../../../../../src/shared/project-agent-key';
import {
  DESIGN_LEVELS,
  PLANNING_LEVELS,
  PROJECT_LEVELS,
  accessParts,
  accessShort,
  agentKeyEnv,
  agentKeyRowId,
  catalogHeadline,
  describeAgentKey,
  expiryChoiceToDescribe,
  expiryChoiceToIso,
  formatKeyDateTime,
  isAgentKeyCatalogEntry,
  sourceLabel,
  sourceSentence,
  sourceSteps,
  sourceWho,
  validityText,
  type AgentKeyAccessView,
  type AgentKeyCatalogEntry,
  type AgentKeyDescription,
  type DescribeInput,
  type ExpiryChoice,
} from '@/lib/agentKeyCatalog';

interface ProjectOption { id: string; name: string; shared?: true }
interface SignDraft {
  label: string;
  scope: 'project' | 'all' | 'create';
  projectId: string;
  alsoCreate: boolean;
  grants: ProjectAgentKeyPermissions;
  expiry: ExpiryChoice;
  date: string;
}
interface FreshKey {
  keyId: string;
  plaintext: string;
  label: string;
  rowId: string;
  describe: DescribeInput;
  scope: object | null;
  expired?: boolean;
}
type KeysState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; scope: object | null; filter: string; canRestrict: boolean; keys: AgentKeyCatalogEntry[]; readError: string };
type SourceFilter = 'all' | 'user' | 'agent' | 'unknown';
type StatusFilter = 'active' | 'inactive';
type SignWay = 'sign' | 'ask';

const defaultDraft = (projectId = ''): SignDraft => ({
  label: '', scope: 'project', projectId, alsoCreate: false, grants: { projectAccess: 'rw' }, expiry: 'never', date: '',
});
const actionClass = 'min-h-[3.25rem] text-base lg:min-h-0 lg:text-sm';
const knownRejection = (err: unknown) => err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408;
const DAY = 86_400_000;
const PAGE_SIZE = 50;
const fieldClass = 'min-h-[3.25rem] w-full rounded-md border border-input bg-background px-3 text-sm lg:min-h-10';

/** 签发草稿 → 与列表同形的范围描述，喂给同一个说明函数。 */
function draftAccess(draft: SignDraft, projects: ProjectOption[]): AgentKeyAccessView {
  const picked = projects.find((p) => p.id === draft.projectId);
  const projectKey = draft.scope === 'project' && !draft.alsoCreate;
  return {
    scope: draft.scope,
    projects: draft.scope === 'project' && draft.projectId ? [{ id: draft.projectId, name: picked?.name || draft.projectId }] : [],
    canCreateProjects: draft.scope === 'create' || draft.alsoCreate,
    // 全局 Key 只有项目读写；管理员、工程规划和设计权限只能给单个项目的 Key。
    grants: projectKey ? draft.grants : draft.scope === 'create' ? {} : { projectAccess: 'rw' },
    ...(projectKey && picked?.shared ? { shared: true as const } : {}),
  };
}

function draftExpiryIso(draft: SignDraft): string | undefined | null {
  return expiryChoiceToIso(draft.expiry, draft.date);
}

function draftBlocker(draft: SignDraft): string {
  if (draft.scope === 'project' && !draft.projectId) return '先选择能访问的项目';
  if (draft.scope === 'project' && !Object.values(draft.grants).some(Boolean)) return '至少选一项能做的事';
  if (draft.expiry === 'date' && draftExpiryIso(draft) === null) return '选择失效日期，不能早于今天';
  return '';
}

export function AccessKeysTab({ onToast }: { onToast: (message: string) => void }): JSX.Element {
  const { status: scope } = useContext(ConsoleAuthContext);
  const sessionOwner = useSettingsSessionOwner();
  const location = useLocation();
  const navigate = useNavigate();
  const projectFilter = new URLSearchParams(location.search).get('project') || '';

  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const currentScope = useRef(scope); currentScope.current = scope;
  const generation = useRef(0);
  const receipt = useRef<HTMLTextAreaElement>(null);

  const [state, setState] = useSettingsSessionState<KeysState>('keys:catalog-state', { status: 'loading' });
  const [projects, setProjects] = useState<ProjectOption[] | null>(null);
  const [projectsError, setProjectsError] = useState('');
  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  const [expanded, setExpanded] = useState<string>('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [signWay, setSignWay] = useState<SignWay>('sign');
  // 本次打开页面期间吊销的 Key 留在「能用」里并标为已吊销，不让它在眼前凭空消失。
  const [justRevoked, setJustRevoked] = useState<string[]>([]);
  const [copyHint, setCopyHint] = useState('');

  const [signOpen, setSignOpen] = useSettingsSessionState<boolean>('keys:sign-open', false);
  const [signing, setSigning] = useSettingsSessionState<boolean>('keys:signing', false, Boolean);
  const [draft, setDraft] = useSettingsSessionState<SignDraft>('keys:sign-draft', defaultDraft());
  const [signError, setSignError] = useSettingsSessionState<string>('keys:sign-error', '', undefined, { keepSession: true });
  const [signUnknown, setSignUnknown] = useSettingsSessionState<boolean>('keys:sign-unknown', false, Boolean);
  const [listSnapshotAvailable, setListSnapshotAvailable] = useSettingsSessionState<boolean>('keys:unknown-read', false);
  const [unknownAttempt, setUnknownAttempt] = useSettingsSessionState<{ label: string; summary: string; startedAt: string } | null>('keys:unknown-attempt', null, undefined, { keepSession: true });
  const [freshKey, setFreshKey] = useSettingsSessionState<FreshKey | null>('keys:fresh', null, Boolean, { expireTo: (value) => (value ? { ...value, plaintext: '', expired: true } : null) });
  const [highlight, setHighlight] = useState('');
  const [revoking, setRevoking] = useSettingsSessionState<string>('keys:revoking', '', Boolean);
  const [revokeUnknown, setRevokeUnknown] = useSettingsSessionState<string[]>('keys:revoke-unknown', [], (value) => value.length > 0);
  const [revokeError, setRevokeError] = useSettingsSessionState<string>('keys:revoke-error', '', undefined, { keepSession: true });
  const revokeUnknownRef = useRef(revokeUnknown); revokeUnknownRef.current = revokeUnknown;

  const visibleFresh = freshKey?.scope === sessionOwner ? freshKey : null;
  const ready = state.status === 'ok' && state.scope === scope && state.filter === projectFilter ? state : null;

  const loadKeys = useCallback(async (preserve = false) => {
    const run = ++generation.current;
    if (!preserve) setState({ status: 'loading' });
    try {
      const suffix = projectFilter ? `?project=${encodeURIComponent(projectFilter)}` : '';
      const data = await apiRequest<{ canIssueRestrictedPermissions?: boolean; keys: unknown[] }>(`/api/global-agent-keys/catalog${suffix}`);
      if (run !== generation.current || currentScope.current !== scope) return;
      if (!Array.isArray(data.keys) || !data.keys.every(isAgentKeyCatalogEntry)) throw new Error('Key 列表格式无法识别，请刷新页面后重试');
      const keys = data.keys as AgentKeyCatalogEntry[];
      setState({ status: 'ok', scope, filter: projectFilter, canRestrict: data.canIssueRestrictedPermissions === true, keys, readError: '' });
      const unresolved = revokeUnknownRef.current.filter((id) => !keys.some((key) => agentKeyRowId(key) === id && Boolean(key.revokedAt)));
      if (revokeUnknownRef.current.length > 0 && unresolved.length === 0) setRevokeError('');
      setRevokeUnknown(unresolved);
      setListSnapshotAvailable(true);
    } catch (err) {
      if (run !== generation.current || currentScope.current !== scope) return;
      const message = err instanceof Error ? err.message : String(err);
      setState((current) => (preserve && current.status === 'ok' && current.scope === scope && current.filter === projectFilter
        ? { ...current, readError: message }
        : { status: 'error', message }));
    }
  }, [scope, projectFilter]);

  useEffect(() => {
    setListSnapshotAvailable(false); setQuery(''); setSourceFilter('all'); setStatusFilter('active'); setExpanded(''); setLimit(PAGE_SIZE); setJustRevoked([]);
    void loadKeys(true);
    return () => { generation.current++; };
  }, [loadKeys]);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ projects?: Array<{ id: string; name?: string; aliasName?: string; slug?: string; agentKeyCollaboration?: boolean }> }>('/api/projects')
      .then((data) => {
        if (cancelled) return;
        setProjects((data.projects || []).map((p) => ({ id: p.id, name: p.aliasName || p.name || p.slug || p.id, ...(p.agentKeyCollaboration ? { shared: true as const } : {}) })));
      })
      .catch((err) => { if (!cancelled) setProjectsError(err instanceof Error ? err.message : String(err)); });
    return () => { cancelled = true; };
  }, [scope]);

  useEffect(() => {
    if (visibleFresh) { receipt.current?.scrollIntoView({ block: 'nearest' }); receipt.current?.focus({ preventScroll: true }); }
  }, [visibleFresh]);
  useEffect(() => {
    if (!visibleFresh && !signing && !signUnknown && revokeUnknown.length === 0) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [visibleFresh, signing, signUnknown, revokeUnknown]);
  useEffect(() => { if (visibleFresh && alive.current) void loadKeys(true); }, [visibleFresh?.keyId, loadKeys]);

  const projectName = (id: string) => projects?.find((p) => p.id === id)?.name || id;

  function openSign(way: SignWay = 'sign'): void {
    setSignError('');
    // 每次打开都从头开始：上次取消时选过的「全部项目」不该悄悄带到这一次。
    setDraft(defaultDraft(projectFilter || (projects?.length === 1 ? projects[0].id : '')));
    setSignWay(way);
    setSignOpen(true);
  }

  async function signKey(): Promise<void> {
    if (signing || visibleFresh || signUnknown || !ready || ready.readError || draftBlocker(draft)) return;
    const requestScope = scope;
    // 没填名称时由页面起名：服务端的默认名用 UTC 时间，和用户看到的签发时间对不上。
    const label = draft.label.trim() || `签发于 ${formatKeyDateTime(Date.now())}`;
    const access = draftAccess(draft, projects || []);
    const expiresAt = draftExpiryIso(draft) || undefined;
    const describe: DescribeInput = { access, expiry: expiresAt ? 'fixed' : 'never', ...(expiresAt ? { expiresAt } : {}) };
    const projectKey = draft.scope === 'project' && !draft.alsoCreate;
    const startedAt = new Date().toISOString();
    generation.current++; setSigning(true); setSignError('');
    try {
      let keyId: string; let plaintext: string;
      if (projectKey) {
        const res = await apiRequest<{ keyId: string; plaintext: string }>(`/api/projects/${encodeURIComponent(draft.projectId)}/agent-keys`, {
          method: 'POST',
          body: {
            label,
            ...draft.grants,
            ...(expiresAt ? { expiresAt } : {}),
          },
        });
        keyId = res.keyId; plaintext = res.plaintext;
      } else {
        const res = await apiRequest<{ keyId: string; plaintext: string }>('/api/global-agent-keys', {
          method: 'POST',
          body: {
            label,
            access: {
              canCreateProjects: access.canCreateProjects,
              projects: draft.scope === 'all' ? 'all' : draft.scope === 'project' ? [draft.projectId] : [],
            },
            ...(expiresAt ? { expiresAt } : {}),
          },
        });
        keyId = res.keyId; plaintext = res.plaintext;
      }
      if (!keyId || !plaintext) throw new Error('签发响应不完整，无法确认明文');
      const rowId = projectKey ? agentKeyRowId({ kind: 'project', projectId: draft.projectId, id: keyId }) : agentKeyRowId({ kind: 'global', id: keyId });
      setFreshKey({ keyId, plaintext, label, rowId, describe, scope: sessionOwner });
      setHighlight(rowId);
      setSignOpen(false);
      if (currentScope.current === requestScope) setCopyHint('');
      setDraft(defaultDraft());
      if (!alive.current || currentScope.current !== requestScope) return;
      onToast(`已签发 ${label}，请保存本次明文`);
    } catch (err) {
      const unknown = !knownRejection(err);
      setSignUnknown(unknown); setListSnapshotAvailable(false);
      if (unknown) {
        // Once the request leaves the dialog, the page owns its warning.
        // Keep the unknown outcome until an explicit operator decision.
        setSignOpen(false);
        setUnknownAttempt({ label, summary: describeAgentKey(describe).headline, startedAt });
      }
      setSignError(`${unknown ? '签发结果未确认，可能已生成 Key。请先重新读取列表核对名称、编号和时间，勿重复签发；丢失的明文无法读回，确认无用后可吊销再签发' : '签发被拒绝，输入已保留'}：${err instanceof Error ? err.message : String(err)}`);
    } finally { setSigning(false); }
  }

  async function revokeKey(key: AgentKeyCatalogEntry): Promise<void> {
    const rowId = agentKeyRowId(key);
    if (revoking || signing || revokeUnknown.includes(rowId)) return;
    const requestScope = scope;
    generation.current++; setRevoking(rowId); setRevokeError(''); setJustRevoked((current) => [...current, rowId]);
    try {
      const url = key.kind === 'project'
        ? `/api/projects/${encodeURIComponent(key.projectId || '')}/agent-keys/${encodeURIComponent(key.id)}`
        : `/api/global-agent-keys/${encodeURIComponent(key.id)}`;
      await apiRequest(url, { method: 'DELETE' });
      if (alive.current && currentScope.current === requestScope) generation.current++;
      if (!alive.current || currentScope.current !== requestScope) return;
      onToast(`已吊销 ${key.label || key.id}`);
      void loadKeys(true);
    } catch (err) {
      const unknown = !knownRejection(err);
      if (unknown) setRevokeUnknown((current) => [...current, rowId]);
      setRevokeError(`${key.label || key.id}：${unknown ? '吊销结果未确认，请重新读取核对，不要根据旧状态判断仍有效' : '吊销被拒绝'}。${err instanceof Error ? err.message : String(err)}`);
    } finally { setRevoking(''); }
  }

  async function copyFresh(as: 'key' | 'env'): Promise<void> {
    if (!visibleFresh) return;
    const requestScope = scope;
    const { plaintext, describe, rowId } = visibleFresh;
    // 只有项目 Key 用 CDS_PROJECT_KEY；「单个项目 + 可建项目」签出来的是全局 Key。
    const projectId = rowId.startsWith('project:') ? describe.access.projects[0]?.id : undefined;
    const text = as === 'env' ? agentKeyEnv({ host: window.location.origin, plaintext, projectId }) : plaintext;
    try { await navigator.clipboard.writeText(text); if (currentScope.current === requestScope) setCopyHint(as === 'env' ? '已复制环境变量，存进 Agent 的运行环境' : '已复制，请存入安全位置'); }
    catch { if (currentScope.current === requestScope) { setCopyHint('复制失败，请在明文框内全选复制'); receipt.current?.focus(); receipt.current?.select(); } }
  }

  const pickProject = (id: string) => navigate({ pathname: location.pathname, search: id ? `?project=${encodeURIComponent(id)}` : '', hash: location.hash }, { replace: true });

  const canPrepareNewIssuance = signUnknown && listSnapshotAvailable && Boolean(ready && !ready.readError);
  const allKeys = ready?.keys || [];
  const needle = query.trim().toLocaleLowerCase();
  const matched = allKeys.filter((key) => {
    if (sourceFilter !== 'all' && key.source.type !== sourceFilter) return false;
    if (!needle) return true;
    return [key.id, key.label, key.createdBy, accessShort(key.access), sourceLabel(key.source), sourceSentence(key.source)]
      .some((value) => value?.toLocaleLowerCase().includes(needle));
  });
  const counts = { active: matched.filter((key) => key.status.usable).length, inactive: matched.filter((key) => !key.status.usable).length };
  const keys = matched.filter((key) => (statusFilter === 'active' ? key.status.usable || justRevoked.includes(agentKeyRowId(key)) : !key.status.usable));
  const shown = keys.slice(0, limit);
  const filtering = Boolean(needle) || sourceFilter !== 'all';
  const filterName = projectFilter ? projectName(projectFilter) : '';
  const blocker = signWay === 'sign' ? draftBlocker(draft) : '';
  const freshDescription = visibleFresh ? describeAgentKey(visibleFresh.describe, projects?.length) : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <KeyRound className="shrink-0" />
            <span className="truncate" title={filterName || undefined}>{filterName ? `${filterName} 的 Agent Key` : 'Agent Key'}</span>
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{ready && allKeys.length > 0 ? catalogHeadline(allKeys) : 'Agent 和脚本访问 CDS 用的凭据。'}</p>
        </div>
        <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
          <ApprovalGuide />
          <Button type="button" className={actionClass} disabled={signing || Boolean(visibleFresh) || signUnknown} onClick={() => openSign()}><Plus />{signUnknown ? '签发待核对' : '签发新 Key'}</Button>
        </div>
      </div>

      {visibleFresh && freshDescription ? (
        <section className="space-y-3 rounded-md border border-warn/60 bg-warn-soft p-4" aria-label="本次签发结果">
          <h3 className="font-semibold">{visibleFresh.expired ? `${visibleFresh.label} 的明文已收起` : '已签发，现在就复制。关闭后无法再查看'}</h3>
          {visibleFresh.expired
            ? <p role="alert" className="text-sm text-warn">明文最多保留 30 分钟，已无法恢复。没保存的话，请吊销编号 {visibleFresh.keyId} 再重新签发。</p>
            : <textarea ref={receipt} aria-label="完整 Key 明文" readOnly value={visibleFresh.plaintext} rows={2} className="w-full resize-none break-all rounded-md border border-input bg-background p-3 font-mono text-sm" onFocus={(event) => event.currentTarget.select()} />}
          <div className="flex flex-wrap items-center gap-2">
            {visibleFresh.expired ? null : (
              <>
                <Button type="button" className={actionClass} onClick={() => void copyFresh('key')}><Copy />复制 Key</Button>
                <Button type="button" className={actionClass} variant="outline" onClick={() => void copyFresh('env')}><Copy />复制为环境变量</Button>
              </>
            )}
            <Button type="button" className={actionClass} variant="ghost" onClick={() => { setFreshKey(null); setCopyHint(''); }}>{visibleFresh.expired ? '知道了，关闭' : '我已保存，关闭'}</Button>
            {copyHint ? <p role="status" className="text-sm">{copyHint}</p> : null}
          </div>
          <p className="text-sm text-muted-foreground">{freshDescription.headline}。{freshDescription.expiry}。{visibleFresh.expired ? '' : '刷新或离开 CDS 会丢失明文。'}</p>
        </section>
      ) : null}

      {signUnknown || (signError && !signOpen) ? (
        <div className="space-y-2">
          <p role="alert" className={`text-sm ${signUnknown ? 'text-warn' : 'text-destructive'}`}>{signUnknown ? '签发结果未确认，可能已生成 Key。明文无法再次读取，请先核对原请求与现有记录，勿重复提交。' : signError}</p>
          {signUnknown && signError ? <details><summary className="min-h-[3.25rem] cursor-pointer py-3 text-sm text-muted-foreground lg:min-h-0 lg:py-1">查看签发错误详情</summary><p className="break-words text-sm text-muted-foreground">{signError}</p></details> : null}
        </div>
      ) : null}
      {unknownAttempt && signUnknown ? <p className="break-words text-sm text-muted-foreground">未确认的请求：{unknownAttempt.label}，{formatKeyDateTime(unknownAttempt.startedAt)}，{unknownAttempt.summary}。</p> : null}
      {canPrepareNewIssuance ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">请核对下方记录的编号、名称和签发时间；无法使用的 Key 应先吊销，处理后再准备新的签发。</p>
          <Button type="button" className={actionClass} variant="outline" disabled={signing} onClick={() => { setSignUnknown(false); setUnknownAttempt(null); setSignWay('sign'); setSignOpen(true); setSignError('原请求结果仍未确认。你已选择在人工核对后准备新的签发；本页不会自动重复上一请求。'); }}>我已核对并处理，重新准备签发</Button>
        </div>
      ) : null}

      <section aria-label="已签发 Key" className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            label="Key 状态"
            value={statusFilter}
            options={[['active', `能用 ${counts.active}`], ['inactive', `已失效 ${counts.inactive}`]]}
            onChange={(value) => { setStatusFilter(value); setLimit(PAGE_SIZE); setExpanded(''); }}
          />
          <input aria-label="搜索 Key" value={query} onChange={(event) => { setQuery(event.target.value); setLimit(PAGE_SIZE); }} placeholder="搜索名称、签发人或编号" className={`${fieldClass} min-w-0 flex-1 basis-48`} />
          <select aria-label="按项目筛选" value={projectFilter} onChange={(event) => pickProject(event.target.value)} className={`${fieldClass} min-w-0 flex-1 basis-36 lg:max-w-[12rem]`}>
            <option value="">所有项目</option>
            {projectFilter && !projects?.some((p) => p.id === projectFilter) ? <option value={projectFilter}>{filterName}</option> : null}
            {(projects || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select aria-label="按签发来源筛选" value={sourceFilter} onChange={(event) => { setSourceFilter(event.target.value as SourceFilter); setLimit(PAGE_SIZE); }} className={`${fieldClass} min-w-0 flex-1 basis-32 lg:max-w-[11rem]`}>
            <option value="all">所有来源</option>
            <option value="user">用户签发</option>
            <option value="agent">AI Agent 签发</option>
            <option value="unknown">来源未记录</option>
          </select>
          <Button type="button" variant="outline" className="h-[3.25rem] w-[3.25rem] shrink-0 p-0 lg:h-10 lg:w-10" aria-label="重新读取列表" title="重新读取列表" disabled={signing || Boolean(revoking)} onClick={() => void loadKeys(true)}><RefreshCw /></Button>
        </div>

        {projectFilter && keys.some((key) => key.access.scope === 'all') ? <p className="text-sm text-muted-foreground">能访问全部项目的 Key 也能访问 {filterName}，所以一起列出。</p> : null}
        {state.status === 'loading' || (state.status === 'ok' && !ready) ? <AgentKeyListSkeleton /> : null}
        {state.status === 'error' ? <ErrorBlock message={state.message} /> : null}
        {ready?.readError ? <p role="alert" className="text-sm text-destructive">读取失败：{ready.readError}。以下为上次读取，不代表当前状态。</p> : null}
        {revokeError ? <p role="alert" className="text-sm text-destructive">{revokeError}</p> : null}

        {ready && keys.length === 0 ? (
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
            <p className="min-w-0 flex-1 basis-56">
              {filtering ? '没有符合条件的 Key。'
                : statusFilter === 'inactive' ? '没有失效的 Key。'
                  : filterName ? `还没有 Agent 能访问 ${filterName}。` : '还没有能用的 Key。'}
            </p>
            {statusFilter === 'active' && filtering && counts.inactive > 0 ? <Button type="button" variant="outline" className={actionClass} onClick={() => setStatusFilter('inactive')}>查看已失效里的 {counts.inactive} 把</Button> : null}
            {statusFilter === 'active' && !filtering && !visibleFresh && !signUnknown ? <Button type="button" variant="outline" className={actionClass} onClick={() => openSign('ask')}>让 Agent 自己申请</Button> : null}
          </div>
        ) : null}

        {shown.length > 0 ? (
          <div>
            <div aria-hidden="true" className={`hidden border-b border-[hsl(var(--hairline-strong))] px-2 pb-2 text-xs font-medium text-muted-foreground ${AGENT_KEY_ROW_GRID}`}>
              <span>Key</span><span>能访问</span><span>最近使用</span><span>有效期</span><span />
            </div>
            {shown.map((key) => {
              const rowId = agentKeyRowId(key);
              return (
                <KeyRow
                  key={rowId}
                  entry={key}
                  rowId={rowId}
                  open={expanded === rowId}
                  fresh={highlight === rowId}
                  totalProjects={projects?.length}
                  revokeUnknown={revokeUnknown.includes(rowId)}
                  revoking={revoking === rowId}
                  revokeDisabled={Boolean(revoking) || signing || revokeUnknown.includes(rowId) || Boolean(ready?.readError)}
                  staleRead={Boolean(ready?.readError)}
                  onToggle={() => setExpanded((current) => (current === rowId ? '' : rowId))}
                  onRevoke={() => revokeKey(key)}
                />
              );
            })}
            {keys.length > limit ? <Button type="button" variant="ghost" className={`mt-2 ${actionClass}`} onClick={() => setLimit((value) => value + PAGE_SIZE)}>再显示 {Math.min(PAGE_SIZE, keys.length - limit)} 把，共 {keys.length} 把</Button> : null}
          </div>
        ) : null}
      </section>

      <Dialog open={signOpen && !signUnknown && !visibleFresh} onOpenChange={(open) => { if (!signing) { setSignOpen(open); if (!open) setSignError(''); } }}>
        <DialogContent frame className="max-w-[36rem]" style={{ width: '36rem' }} aria-describedby={undefined}>
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-3 border-b border-[hsl(var(--hairline))] px-5 py-4 pr-14">
            <DialogTitle className="text-base font-semibold">签发新 Key</DialogTitle>
            <Segmented label="授权方式" value={signWay} disabled={signing} options={[['sign', '我来签发'], ['ask', '让 Agent 申请']]} onChange={setSignWay} />
          </div>
          {signWay === 'sign'
            ? <SignForm draft={draft} setDraft={setDraft} projects={projects} projectsError={projectsError} disabled={signing} canRestrict={ready?.canRestrict === true} />
            : <AskForm draft={draft} setDraft={setDraft} projects={projects} projectsError={projectsError} />}
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 border-t border-[hsl(var(--hairline))] px-5 py-3">
            <p role={signError ? 'alert' : undefined} className={`min-w-0 flex-1 basis-40 text-sm ${signError ? 'text-destructive' : 'text-muted-foreground'}`}>{signWay === 'sign' ? signError || blocker : ''}</p>
            <Button type="button" variant="outline" className={actionClass} disabled={signing} onClick={() => { setSignOpen(false); setSignError(''); }}>{signWay === 'sign' ? '取消' : '关闭'}</Button>
            {signWay === 'sign' ? (
              <Button type="button" className={actionClass} disabled={signing || signUnknown || Boolean(blocker) || !ready || Boolean(ready.readError)} onClick={() => void signKey()}>
                {signing ? <Loader2 className="animate-spin" /> : <KeyRound />}{signing ? '正在签发' : '签发'}
              </Button>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 列表的列：表头与每一行共用；< lg 时每行改为两列小卡。 */

function Segmented<T extends string>({ label, value, options, onChange, disabled, locked = [] }: {
  label: string; value: T; options: Array<[T, string]>; onChange: (value: T) => void; disabled?: boolean; locked?: string[];
}): JSX.Element {
  return (
    <div role="group" aria-label={label} className="inline-flex max-w-full flex-wrap justify-self-start gap-1 rounded-md border border-input p-1">
      {options.map(([option, text]) => (
        <button key={option} type="button" aria-pressed={value === option} disabled={disabled || locked.includes(option)} onClick={() => onChange(option)}
          className={`min-h-[2.75rem] rounded px-3 text-sm disabled:opacity-50 lg:min-h-8 ${value === option ? 'bg-primary-soft font-semibold text-primary' : 'text-muted-foreground hover:text-foreground'}`}>
          {text}
        </button>
      ))}
    </div>
  );
}

function relativeTime(value?: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < DAY) return `${Math.round(diff / 3_600_000)} 小时前`;
  if (diff < 30 * DAY) return `${Math.round(diff / DAY)} 天前`;
  return formatKeyDateTime(at).slice(0, 10);
}

function SourceMark({ entry }: { entry: AgentKeyCatalogEntry }): JSX.Element {
  const { type } = entry.source;
  const Icon = type === 'user' ? UserRound : type === 'agent' ? Bot : CircleHelp;
  const tone = type === 'user' ? 'text-foreground' : type === 'agent' ? 'text-info' : 'text-muted-foreground';
  return <span className={`inline-flex shrink-0 items-center gap-1 font-medium ${tone}`}><Icon className="h-4 w-4" />{sourceLabel(entry.source)}</span>;
}

function AccessList({ description }: { description: AgentKeyDescription }): JSX.Element {
  const heading = 'text-xs font-semibold text-muted-foreground';
  return (
    <div className="grid content-start gap-3 sm:grid-cols-2">
      <div className="space-y-1"><h4 className={heading}>能做</h4><ul className="list-disc space-y-0.5 pl-5 text-sm marker:text-ok">{description.can.map((line) => <li key={line}>{line}</li>)}</ul></div>
      <div className="space-y-1"><h4 className={heading}>限制</h4><ul className="list-disc space-y-0.5 pl-5 text-sm marker:text-muted-foreground">{description.cannot.map((line) => <li key={line}>{line}</li>)}</ul></div>
    </div>
  );
}

function KeyRow({ entry, rowId, open, fresh, totalProjects, revokeUnknown, revoking, revokeDisabled, staleRead, onToggle, onRevoke }: {
  entry: AgentKeyCatalogEntry; rowId: string; open: boolean; fresh: boolean; totalProjects?: number;
  revokeUnknown: boolean; revoking: boolean; revokeDisabled: boolean; staleRead: boolean;
  onToggle: () => void; onRevoke: () => Promise<void>;
}): JSX.Element {
  const { usable, code } = entry.status;
  const description = describeAgentKey({ access: entry.access, expiry: entry.expiry, expiresAt: entry.expiresAt }, totalProjects);
  const access = accessParts(entry.access);
  const detailsId = `agent-key-details-${rowId.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const validity = revokeUnknown ? '吊销结果未确认' : `${validityText(entry)}${staleRead ? '（上次读取）' : ''}`;
  const validityTone = revokeUnknown || code === 'expiring' ? 'font-medium text-warn' : usable ? '' : 'text-muted-foreground';
  const small = 'text-xs text-muted-foreground';
  return (
    <article data-agent-key-id={entry.id} className={`border-b border-[hsl(var(--hairline))] ${fresh && usable ? 'bg-primary-soft' : ''}`}>
      <div className={`relative grid grid-cols-2 items-center gap-x-4 gap-y-2 rounded-md px-2 py-3 text-sm hover:bg-[hsl(var(--surface-sunken))] ${AGENT_KEY_ROW_GRID}`}>
        <div className="col-span-2 min-w-0 space-y-1 lg:col-span-1">
          <button type="button" aria-expanded={open} aria-controls={detailsId} onClick={onToggle}
            className={`max-w-full break-words text-left font-medium after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:outline-primary ${usable ? '' : 'text-muted-foreground'}`}>
            {entry.label || entry.id}
          </button>
          {fresh && usable ? <span className="ml-2 rounded-full bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground">刚签发</span> : null}
          <p className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 ${small}`}><SourceMark entry={entry} />{sourceWho(entry.source) ? <span>{sourceWho(entry.source)}</span> : null}<span title={formatKeyDateTime(entry.createdAt)}>{relativeTime(entry.createdAt)}</span></p>
        </div>
        <div className="min-w-0">
          <p className={`break-words ${usable && entry.access.scope === 'all' ? 'font-medium text-warn' : ''}`}>{access.scope}</p>
          <p className={small}>{access.permission}</p>
        </div>
        <p title={entry.lastUsedAt ? formatKeyDateTime(entry.lastUsedAt) : undefined} className={entry.lastUsedAt ? '' : 'text-muted-foreground'}><span className={`block lg:hidden ${small}`}>最近使用</span>{relativeTime(entry.lastUsedAt) || '从未使用'}</p>
        <p className={validityTone}><span className={`block font-normal lg:hidden ${small}`}>有效期</span>{validity}</p>
        <div className="flex items-center justify-end gap-2">
          {entry.revokedAt ? null : (
            <div className="relative z-10">
              <ConfirmAction
                scopeKey={rowId}
                title={`吊销 ${entry.label || entry.id}？`}
                description={`${entry.lastUsedAt ? `${relativeTime(entry.lastUsedAt)}用过。` : '上次读取列表时它还没被用过。'}正在用它的 Agent 会立刻断开。吊销后不能恢复，记录会保留。`}
                confirmLabel="确认吊销"
                onConfirm={onRevoke}
                disabled={revokeDisabled}
                trigger={<Button type="button" className={actionClass} variant="outline" size="sm">{revoking ? '正在吊销' : '吊销'}</Button>}
              />
            </div>
          )}
          <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
        </div>
      </div>
      {open ? (
        <div id={detailsId} className="grid gap-5 px-2 pb-5 pt-1 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          {usable ? <AccessList description={description} /> : <p className="text-sm text-muted-foreground">{validityText(entry)}，不能再用来访问 CDS。{entry.revokedAt ? `吊销于 ${formatKeyDateTime(entry.revokedAt)}。` : ''}</p>}
          <div className="space-y-3 text-sm">
            <div className="space-y-1">
              <h4 className="text-xs font-semibold text-muted-foreground">怎么来的</h4>
              <ol className="list-decimal space-y-0.5 pl-5">{sourceSteps(entry.source).map((line) => <li key={line}>{line}</li>)}</ol>
            </div>
            <p className={`break-all ${small}`}>
              签发于 {formatKeyDateTime(entry.createdAt)} · 编号 <span className="font-mono">{entry.id}</span>{usable && entry.expiry !== 'never' ? ` · ${description.expiry}` : ''}
            </p>
          </div>
          {entry.kind === 'project' && entry.projectId ? <KeyActivity projectId={entry.projectId} keyId={entry.id} /> : null}
        </div>
      ) : null}
    </article>
  );
}

type KeyActivityRow = { id: string; kind: 'read' | 'write' | 'beat'; text: string; object?: string; ok: boolean; at: string; count: number };

/** 这把 Key 最近读写了什么。展开时才读，短时间重复读同一个对象只算一条。 */
function KeyActivity({ projectId, keyId }: { projectId: string; keyId: string }): JSX.Element {
  const [state, setState] = useState<{ rows?: KeyActivityRow[]; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setState({});
    apiRequest<{ items: KeyActivityRow[] }>(`/api/projects/${encodeURIComponent(projectId)}/agent-keys/${encodeURIComponent(keyId)}/activity`)
      .then((data) => { if (active) setState({ rows: data.items }); })
      .catch((error) => { if (active) setState({ error: error instanceof Error ? error.message : '请稍后重试' }); });
    return () => { active = false; };
  }, [projectId, keyId, attempt]);
  return (
    <section aria-label="最近读写" className="space-y-1 text-sm lg:col-span-2">
      <h4 className="text-xs font-semibold text-muted-foreground">最近读写</h4>
      {state.error ? (
        <p role="alert" className="text-destructive">读写记录读取失败：{state.error}<Button type="button" variant="ghost" size="sm" className={actionClass} onClick={() => setAttempt((value) => value + 1)}>重试</Button></p>
      ) : !state.rows ? <p className="text-muted-foreground">正在读取</p>
        : !state.rows.length ? <p className="text-muted-foreground">最近 14 天没有读写记录。</p> : (
          <ul className="max-h-72 overflow-y-auto">
            {state.rows.map((row) => (
              <li key={row.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1">
                <time dateTime={row.at} title={formatKeyDateTime(row.at)} className="w-24 shrink-0 text-xs text-muted-foreground">{relativeTime(row.at)}</time>
                <span className={row.kind === 'read' ? 'text-muted-foreground' : ''}>{row.ok ? '' : '没成功：'}{row.text}{row.count > 1 ? `（${row.count} 次）` : ''}</span>
                {row.object ? <span className="break-all font-mono text-xs text-muted-foreground">{row.object}</span> : null}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

const SCOPE_ALL = '::all';
const SCOPE_CREATE = '::create';
const levels = <T extends string>(map: Record<T, string>): Array<[T | 'none', string]> => [['none', '不给'], ...(Object.entries(map) as Array<[T, string]>)];
const EXPIRY_OPTIONS: Array<[ExpiryChoice, string]> = [['never', '永久'], ['1', '1 天'], ['7', '7 天'], ['30', '30 天'], ['90', '90 天'], ['date', '指定日期']];

interface FormProps {
  draft: SignDraft;
  setDraft: (update: (current: SignDraft) => SignDraft) => void;
  projects: ProjectOption[] | null;
  projectsError: string;
  disabled?: boolean;
}

/** 能访问哪些项目：单个项目、全部项目、只能建新项目放在同一个下拉里。 */
function ScopeSelect({ draft, setDraft, projects, projectsError, disabled, allowAll }: FormProps & { allowAll: boolean }): JSX.Element {
  const loading = projects === null && !projectsError;
  const value = draft.scope === 'all' ? (allowAll ? SCOPE_ALL : '') : draft.scope === 'create' ? SCOPE_CREATE : draft.projectId;
  const pick = (next: string) => setDraft((current) => {
    if (next === SCOPE_ALL) return { ...current, scope: 'all', projectId: '', grants: { projectAccess: 'rw' } };
    if (next === SCOPE_CREATE) return { ...current, scope: 'create', projectId: '', grants: { projectAccess: 'rw' }, alsoCreate: false };
    return { ...current, scope: 'project', projectId: next };
  });
  return (
    <label className="grid gap-2 text-sm font-medium">能访问
      <select aria-label="能访问" value={value} disabled={disabled || loading} onChange={(event) => pick(event.target.value)} className={`${fieldClass} font-normal`}>
        <option value="" disabled>{loading ? '正在读取项目' : '选择项目'}</option>
        {projects?.length ? <optgroup label="一个项目">{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</optgroup> : null}
        <optgroup label="其他范围">
          {allowAll ? <option value={SCOPE_ALL}>全部项目，包括以后新建的</option> : null}
          <option value={SCOPE_CREATE}>只能创建新项目</option>
        </optgroup>
      </select>
      {projectsError ? <span role="alert" className="font-normal text-destructive">项目列表读取失败：{projectsError}</span> : null}
    </label>
  );
}

function SignForm(props: FormProps & { canRestrict: boolean }): JSX.Element {
  const { draft, setDraft, projects, disabled, canRestrict } = props;
  const patch = (next: Partial<SignDraft>) => setDraft((current) => ({ ...current, ...next }));
  const description = describeAgentKey(
    { access: draftAccess(draft, projects || []), ...expiryChoiceToDescribe(draft.expiry, draft.date) },
    projects?.length,
  );
  const { projectAccess, planningAccess, designAccess } = draft.grants;
  const [more, setMore] = useState(Boolean(planningAccess || designAccess));
  const grant = <K extends keyof ProjectAgentKeyPermissions>(key: K, value: ProjectAgentKeyPermissions[K] | 'none') => setDraft((current) => {
    const grants = { ...current.grants, [key]: value === 'none' ? undefined : value };
    // 「也能创建新项目」签的是全局 Key，只有项目读写，不能和其他权限组合。
    return { ...current, grants, alsoCreate: current.alsoCreate && grants.projectAccess === 'rw' && !grants.planningAccess && !grants.designAccess };
  });
  const canAlsoCreate = draft.scope === 'all' || (projectAccess === 'rw' && !planningAccess && !designAccess);
  const high = description.risk.level === 'high';
  const chosen = draft.scope !== 'project' || Boolean(draft.projectId);
  const legend = 'pb-2 text-sm font-medium';

  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
      <ScopeSelect {...props} allowAll />

      {draft.scope === 'create' ? null : (
        <fieldset className="space-y-2" disabled={disabled}>
          <legend className={legend}>能做什么</legend>
          {draft.scope === 'project' ? (
            <div className="grid justify-items-start gap-3">
              <Segmented label="部署和配置" value={projectAccess || 'none'} disabled={disabled} locked={canRestrict ? [] : ['admin']}
                options={[...levels(PROJECT_LEVELS).slice(1), ['none', '不能部署']]} onChange={(value) => { grant('projectAccess', value); if (value === 'none') setMore(true); }} />
              {more ? (
                <div className="grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center">
                  <span className="text-sm">工程规划</span>
                  <Segmented label="工程规划" value={planningAccess || 'none'} disabled={disabled} locked={canRestrict ? [] : ['read', 'propose']}
                    options={levels(PLANNING_LEVELS)} onChange={(value) => grant('planningAccess', value)} />
                  <span className="text-sm">设计稿</span>
                  <Segmented label="设计稿" value={designAccess || 'none'} disabled={disabled} locked={canRestrict ? [] : ['read', 'feedback', 'publish']}
                    options={levels(DESIGN_LEVELS)} onChange={(value) => grant('designAccess', value)} />
                </div>
              ) : <button type="button" className="min-h-[2.75rem] text-sm text-primary hover:underline lg:min-h-0" onClick={() => setMore(true)}>再加上工程规划或设计稿的权限</button>}
              {canRestrict ? null : <p className="text-sm text-muted-foreground">项目管理员、工程规划和设计稿权限只能由登录的系统管理员签发。</p>}
            </div>
          ) : <p className="text-sm">读写</p>}
          {canAlsoCreate ? (
            <label className="flex min-h-[2.75rem] items-center gap-2 text-sm lg:min-h-0">
              <input type="checkbox" className="h-4 w-4 accent-[hsl(var(--primary))]" checked={draft.alsoCreate} onChange={(event) => patch({ alsoCreate: event.target.checked })} />
              也能创建新项目
            </label>
          ) : null}
        </fieldset>
      )}

      <fieldset className="space-y-2" disabled={disabled}>
        <legend className={legend}>有效期</legend>
        <Segmented label="有效期" value={draft.expiry} disabled={disabled} options={EXPIRY_OPTIONS} onChange={(expiry) => patch({ expiry })} />
        {draft.expiry === 'date' ? <input type="date" aria-label="失效日期" value={draft.date} onChange={(event) => patch({ date: event.target.value })} className={fieldClass} /> : null}
      </fieldset>

      <label className="grid gap-2 text-sm font-medium">名称（可不填）
        <input className={`${fieldClass} font-normal`} placeholder="写给谁用，例如 Claude Code 部署调试" value={draft.label} maxLength={100} disabled={disabled} onChange={(event) => patch({ label: event.target.value })} />
      </label>

      {chosen ? (
        <section aria-label="这把 Key 能做什么" aria-live="polite" className={`rounded-md p-3 text-sm ${high ? 'bg-bad-soft' : 'bg-[hsl(var(--surface-sunken))]'}`}>
          <p className={`font-medium ${high ? 'text-bad' : ''}`}>{description.headline}。</p>
          <p className="mt-1 text-muted-foreground">{description.expiry}。{!high ? '' : draft.scope === 'all' ? '泄露会影响整个 CDS，只需要一个项目时请改选那个项目。' : '这把 Key 能删除项目，只交给你信任的 Agent。'}</p>
          <details className="mt-1">
            <summary className="cursor-pointer py-1 text-muted-foreground hover:text-foreground">完整权限</summary>
            <div className="pt-2"><AccessList description={description} /></div>
          </details>
        </section>
      ) : null}
    </div>
  );
}

/** 目录加载失败或签发回执待确认时，仍可以独立查看。 */
function ApprovalGuide(): JSX.Element {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'manual'>('idle');
  const policy = AGENT_APPROVAL_POLICY;
  const prompt = agentApprovalPrompt(window.location.origin);
  async function copyPrompt(): Promise<void> {
    try { await navigator.clipboard.writeText(prompt); setCopy('copied'); }
    catch { setCopy('manual'); }
  }
  return (
    <Dialog onOpenChange={() => setCopy('idle')}>
      <DialogTrigger asChild>
        <Button type="button" variant="secondary" className={actionClass}><ShieldCheck />审批方式</Button>
      </DialogTrigger>
      <DialogContent frame className="max-w-[38rem]" style={{ width: '38rem' }}>
        <div className="shrink-0 px-5 pb-3 pt-4">
          <DialogTitle className="pr-10 text-base font-semibold">审批方式</DialogTitle>
          <DialogDescription className="mt-1">{policy.summary}</DialogDescription>
        </div>
        <div role="region" aria-label="审批规则" tabIndex={0} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-2 text-sm">
          <ol className="space-y-3">
            {policy.rules.map((rule, i) => (
              <li key={rule.id} className="flex items-start gap-3">
                <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-full bg-secondary font-medium text-secondary-foreground">{i + 1}</span>
                <div className="min-w-0">
                  <h3 className="font-semibold leading-6">{rule.label}</h3>
                  <p className="leading-relaxed">{rule.when}<span className="text-muted-foreground">{rule.action}</span></p>
                </div>
              </li>
            ))}
          </ol>
          <div className="space-y-1 rounded-md bg-[hsl(var(--surface-sunken))] p-3 leading-relaxed">
            <h3 className="font-semibold">哪些可以一起申请？</h3>
            <p>{policy.grouping}</p>
            <p>{policy.duration}</p>
            <p className="text-muted-foreground">{policy.boundary}</p>
          </div>
          {copy === 'manual' ? (
            <label className="block">请选中下方文字手动复制
              <textarea autoFocus readOnly rows={4} className="mt-2 w-full rounded-md bg-secondary p-2" onFocus={e => e.currentTarget.select()} value={prompt} />
            </label>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 py-3">
          <p role="status" className="text-sm text-muted-foreground">{copy === 'copied' ? '已复制，不含 Key' : copy === 'manual' ? '复制失败，请手动复制' : 'Agent 可直接读取同一份规则'}</p>
          <Button type="button" variant="secondary" className={actionClass} onClick={() => void copyPrompt()}><Copy />复制给 Agent</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 让 Agent 自己申请：用户只需把一句话发给 Agent，再在 CDS 批准，不经手密钥。 */
function AskForm(props: FormProps): JSX.Element {
  const { draft } = props;
  const [copyHint, setCopyHint] = useState('');
  const target = draft.scope === 'create' ? '--new-project' : draft.projectId ? `--project ${draft.projectId}` : '';
  const message = target ? [
    `用 cds 技能接入 CDS。${agentApprovalPrompt(window.location.origin)}`,
    `先复用已有授权或跟进原申请。仅在确需${draft.scope === 'create' ? '创建项目' : '项目接入'}时填写实际名称和用途，运行以下命令。`,
    `cdscli connect --host ${window.location.origin} ${target} --agent "你的名称" --purpose "本次任务、对象和影响"`,
  ].join('\n') : '';
  useEffect(() => { setCopyHint(''); }, [message]);
  async function copy(): Promise<void> {
    try { await navigator.clipboard.writeText(message); setCopyHint('已复制'); } catch { setCopyHint('复制失败，请选中上面的文字手动复制'); }
  }
  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
      <ScopeSelect {...props} allowAll={false} />
      {message ? (
        <div className="space-y-2">
          <p className="text-sm font-medium">把这句话发给 Agent</p>
          <p className="select-all whitespace-pre-wrap break-all rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3 font-mono text-xs leading-relaxed">{message}</p>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" className={actionClass} onClick={() => void copy()}><Copy />复制</Button>
            {copyHint ? <p role="status" className="text-sm">{copyHint}</p> : null}
          </div>
        </div>
      ) : null}
      <p className="text-sm text-muted-foreground">已有权限够用时，Agent 会直接继续。需要审批时，在 CDS 信息中心核对范围和用途。Key 由 Agent 自己保存。</p>
    </div>
  );
}
