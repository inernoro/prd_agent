import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { ApiError, apiRequest } from '@/lib/api';
import { agentKeyRowId, formatKeyDateTime, type AgentKeyCatalogEntry } from '@/lib/agentKeyCatalog';
import { useSettingsSessionOwner, useSettingsSessionState } from '../useSettingsSessionState';
import { Section } from '../components';

type Target = { projectId: string; keyId: string; projectName: string };
type Credential = {
  id: string;
  kind: 'project' | 'user';
  label?: string;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  status: 'active' | 'expired' | 'revoked' | 'principal-disabled' | 'grant-revoked';
  projectId?: string;
  projectIds?: string[];
  issuedByCredentialId?: string;
  downstream?: Target[];
};
interface Overview {
  rows: Array<{
    principal: { id: string; name: string };
    grants: Array<{ projectId: string; projectName?: string }>;
    activeCredentials: Credential[];
    retiredCredentials: Credential[];
  }>;
  unclaimed: Credential[];
}
interface Connection extends Credential {
  account: string;
  /** 同一凭据可能在多处被使用，只认服务端记录的关联。 */
  projects: Map<string, string>;
  recent?: string;
}

export type KeyOwner = { account?: string; connectionId?: string; deviceName?: string; unclaimed?: true };

function projectRef(c: Credential): string {
  return agentKeyRowId({ kind: 'project', projectId: c.projectId, id: c.id });
}

function buildDirectory(data: Overview) {
  const connections = new Map<string, Connection>();
  const owners = new Map<string, KeyOwner>();
  for (const row of data.rows) {
    const credentials = [...row.activeCredentials, ...row.retiredCredentials];
    const account = row.principal.name || row.principal.id;
    for (const c of credentials) {
      if (c.kind !== 'user') continue;
      const projects = new Map<string, string>();
      const grants = new Map(row.grants.map(g => [g.projectId, g.projectName || g.projectId]));
      for (const id of c.projectIds ?? grants.keys()) projects.set(id, grants.get(id) || id);
      for (const target of c.downstream || []) projects.set(target.projectId, target.projectName || target.projectId);
      connections.set(c.id, { ...c, account, projects, recent: c.lastUsedAt });
    }
    for (const c of credentials) {
      if (c.kind !== 'project' || !c.projectId) continue;
      owners.set(projectRef(c), { account, connectionId: c.issuedByCredentialId });
      const device = c.issuedByCredentialId && connections.get(c.issuedByCredentialId);
      if (device && c.lastUsedAt && Date.parse(c.lastUsedAt) > (Date.parse(device.recent || '') || 0)) {
        device.recent = c.lastUsedAt;
      }
    }
  }
  for (const c of data.unclaimed) {
    if (c.kind === 'project' && c.projectId && c.status === 'active') owners.set(projectRef(c), { unclaimed: true });
  }
  return { connections, owners };
}
type Directory = ReturnType<typeof buildDirectory>;

export function keyOwner(entry: AgentKeyCatalogEntry, directory?: Directory): KeyOwner {
  const owner = directory?.owners.get(agentKeyRowId(entry));
  const connectionId = owner?.connectionId || (entry.source.type === 'agent' ? entry.source.credentialId : undefined);
  const device = connectionId ? directory?.connections.get(connectionId) : undefined;
  return { ...owner, connectionId, deviceName: device?.label };
}

type Action = { kind: 'disconnect'; connection: Connection }
  | { kind: 'claim'; entry: AgentKeyCatalogEntry; user: { id: string; name: string } };
type Feedback = { id: string; message: string; status: 'pending' | 'unknown' | 'changed' | 'done' };
const validTargets = (targets?: Target[]): targets is Target[] => Array.isArray(targets) &&
  targets.every(t => typeof t?.keyId === 'string' && t.keyId && typeof t.projectId === 'string' && t.projectId);

// 本人设备只走控制站原地址。预览透传不能代替本人登录，失败时也不能回退到管理接口。
async function myDevicesRequest<T>({ signal, revoke }: {
  signal?: AbortSignal; revoke?: { id: string; expectedTargets: Array<Pick<Target, 'keyId' | 'projectId'>> };
}): Promise<T> {
  const url = '/api/me/devices' + (revoke ? `/${encodeURIComponent(revoke.id)}/revoke` : '');
  const res = await fetch(url, {
    credentials: 'same-origin', redirect: 'error', signal,
    ...(revoke ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedTargets: revoke.expectedTargets }),
    } : {}),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new ApiError(res.status, body, '无法核对本人设备');
  return body as T;
}

type DeviceSource = { keys: AgentKeyCatalogEntry[] | undefined } | { accountId: string; revision: number };
type DisconnectResult = { ok: boolean; revoked: string; cascadedCount: number };

/** 与 Key 目录分开读取。旧站或设备接口故障时，仍可查 Key，不能猜测级联范围。 */
export function useAgentKeyDevices(source: DeviceSource, reload: () => void) {
  const personal = 'accountId' in source;
  const accountId = personal ? source.accountId : undefined;
  const version = personal ? accountId && JSON.stringify([accountId, source.revision]) : source.keys;
  const [snapshot, setSnapshot] = useState<{ version: typeof version; directory?: Directory }>();
  const [feedback, setFeedback] = useSettingsSessionState<Feedback | null>(personal ? 'my:device-action' : 'keys:device-action', null,
    state => state?.status === 'pending' || state?.status === 'unknown');
  const owner = useSettingsSessionOwner();
  const latest = useRef({ owner, reload });
  latest.current = { owner, reload };
  const guard = useRef(false);
  useEffect(() => {
    if (!version) return;
    const controller = new AbortController();
    const { signal } = controller;
    const read = personal ? myDevicesRequest<Overview>({ signal }) : apiRequest<Overview>('/api/identity/overview', { signal });
    read.then(data => {
      if (signal.aborted) return;
      if (personal && (data.unclaimed.length > 0 || data.rows.length > 1 || data.rows.some(row =>
        row.principal.id !== `human:${accountId}` ||
        [...row.activeCredentials, ...row.retiredCredentials].some(c => c.kind !== 'user')
      ))) throw new Error('本人设备范围不一致');
      setSnapshot({ version, directory: buildDirectory(data) });
    }).catch(() => { if (!signal.aborted) setSnapshot({ version }); });
    return () => controller.abort();
  }, [version, personal, accountId]);
  const ready = version && snapshot?.version === version ? snapshot : undefined;
  const directory = ready?.directory;
  const pending = feedback?.status === 'pending';
  const locked = feedback?.status === 'unknown' || pending;

  async function perform(action: Action) {
    if (!directory || guard.current || locked || latest.current.owner !== owner) return;
    if (personal && action.kind !== 'disconnect') return;
    const id = action.kind === 'disconnect' ? action.connection.id : agentKeyRowId(action.entry);
    if (action.kind === 'disconnect' && (directory.connections.get(id) !== action.connection
      || !validTargets(action.connection.downstream))) return;
    if (action.kind === 'claim' && (!action.entry.projectId || !directory.owners.get(id)?.unclaimed)) return;
    const name = action.kind === 'disconnect' ? `连接 ${id}` : `Key ${action.entry.id}`;
    const task = action.kind === 'disconnect' ? '断开' : '绑定';
    guard.current = true;
    setFeedback({ id, status: 'pending', message: `正在${task}${name}…` });
    try {
      if (action.kind === 'disconnect') {
        const expectedTargets = action.connection.downstream!.map(({ projectId, keyId }) => ({ projectId, keyId }));
        const result = personal
          ? await myDevicesRequest<DisconnectResult>({ revoke: { id, expectedTargets } })
          : await apiRequest<DisconnectResult>(
            `/api/identity/user-credentials/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: { expectedTargets } });
        if (result.ok !== true || result.revoked !== id || result.cascadedCount !== expectedTargets.length) throw new Error();
        setFeedback({ id, status: 'done', message: `已断开${name}，已吊销 ${result.cascadedCount} 把关联 Key。` });
      } else {
        const { entry, user } = action;
        const result = await apiRequest<{ claimed: boolean; projectId: string; keyId: string; userId: string }>(
          `/api/identity/legacy-credentials/${encodeURIComponent(entry.projectId!)}/${encodeURIComponent(entry.id)}/claim`,
          { method: 'POST', body: { userId: user.id } });
        if (!result.claimed || result.keyId !== entry.id || result.projectId !== entry.projectId || result.userId !== user.id) throw new Error();
        setFeedback({ id, status: 'done', message: `已将 ${name} 绑定给 ${user.name}，原有项目权限保持不变。` });
      }
    } catch (error) {
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      setFeedback({ id, status: rejected ? 'changed' : 'unknown', message: rejected
        ? error.status === 409 ? `${name} 的影响范围或归属已变化，未${task}。请重新核对。` : `未能${task}${name}，请核实当前账号和项目权限。`
        : `${name} 的${task}结果未确认。请重新读取并核对状态，勿重复操作。` });
    } finally {
      guard.current = false;
      if (latest.current.owner === owner) {
        setSnapshot(undefined);
        latest.current.reload();
      }
    }
  }
  return { personal, directory, failed: Boolean(ready && !directory), pending, locked, feedback, perform,
    acknowledge: () => { if (directory && !pending) setFeedback(null); } };
}

type Devices = ReturnType<typeof useAgentKeyDevices>;
const control = 'ak-device-action cds-touch-target';
const states = { active: '可用', expired: '已过期', revoked: '已断开', 'principal-disabled': '账号停用', 'grant-revoked': '授权收回' };

export function DeviceFeedback({ devices, disabled, className = control }: {
  devices: Devices; disabled?: boolean; className?: string;
}) {
  if (!devices.feedback) return null;
  return <div role={devices.feedback.status === 'pending' || devices.feedback.status === 'done' ? 'status' : 'alert'}
    className="flex flex-wrap items-center gap-2 py-2 text-sm [overflow-wrap:anywhere]">
    {devices.pending && <Loader2 className="animate-spin" />}{devices.feedback.message}
    {!devices.pending && devices.directory && !disabled && <Button type="button" variant="secondary" className={className}
      onClick={devices.acknowledge}>{devices.feedback.status === 'unknown' ? '已核对结果' : '关闭'}</Button>}
  </div>;
}

export function MyDeviceConnections({ accountId, mobile }: { accountId: string; mobile: boolean }) {
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const refresh = () => setRevision(value => value + 1);
  const devices = useAgentKeyDevices({ accountId, revision }, refresh);
  return <Section title="我的设备" description="查看本人接入的工作区。断开前请核对连接编号和关联项目。"
    actions={<Button type="button" variant="ghost" className={control} disabled={devices.pending || (!devices.directory && !devices.failed)}
      onClick={refresh}>刷新设备</Button>}>
    <div className="ak-catalog min-w-0 space-y-2">
      <DeviceFeedback devices={devices} />
      {((devices.directory?.connections.size ?? 0) > 5 || query) && (
        <input value={query} onChange={e => setQuery(e.target.value)} aria-label="搜索本人设备" placeholder="搜索设备、连接编号或项目"
          type="search" className="min-h-11 w-full rounded-md bg-secondary px-3 text-base lg:text-sm" />
      )}
      <DeviceDirectory devices={devices} project="" query={query.trim().toLocaleLowerCase()} mobile={mobile}
        disabled={false} onRefresh={refresh} />
    </div>
  </Section>;
}

/** 项目筛选只控制展示哪些连接。断开范围必须列出所有项目，不能筛掉站内其他目标。 */
export function DeviceDirectory({ devices, project, query, disabled, mobile, onKeys, onRefresh, untracked, onUntracked }: {
  devices: Devices; project: string; query: string; disabled: boolean; mobile: boolean;
  onKeys?: (id: string) => void; onRefresh: () => void; untracked?: number; onUntracked?: () => void;
}) {
  const [expanded, setExpanded] = useState('');
  const [history, setHistory] = useState(false);
  const [copied, setCopied] = useState<string>();
  const target = project && /^[a-zA-Z0-9_-]+$/.test(project) ? `--project ${project} --device-code` : '--recover';
  const prompt = `在当前项目仓库用 CDS 公共技能，先检查已保存的项目授权。换设备需要恢复时运行 cdscli connect --host ${window.location.origin} ${target}。需要区分设备可加 --device-name 并注明本地或云端。只核对当前项目，复用原权限，不转发 Key。`;
  const checkPrompt = `请用 CDS 公共技能运行 cdscli auth devices --host ${window.location.origin}，核对本机保存的项目与设备名称。只报告项目、设备标识及是否匹配当前仓库，不发送 Key，不签发新凭据。`;
  async function copyInstruction(text: string, result: string) {
    try { await navigator.clipboard.writeText(text); setCopied(result); }
    catch { setCopied(`请复制给 Agent。\n${text}`); }
  }
  const rows = [...(devices.directory?.connections.values() || [])]
    .filter(c => (!project || c.projects.has(project)) && (!query || [
      c.account, c.label, c.id, ...c.projects.keys(), ...c.projects.values(), ...c.downstream?.map(t => t.keyId) || [],
    ].some(s => s?.toLocaleLowerCase().includes(query))))
    .sort((a, b) => (Date.parse(b.recent || b.createdAt) || 0) - (Date.parse(a.recent || a.createdAt) || 0));
  // 连接先到期、下游 Key 后到期时，不把仍需处理的 Key 藏进历史。
  const needsAttention = (c: Connection) => c.status === 'active' || Boolean(c.downstream?.length);
  const current = rows.filter(needsAttention);
  const retired = rows.filter(c => !needsAttention(c));
  const renderRow = (c: Connection) => {
    const targets = validTargets(c.downstream) ? c.downstream : undefined;
    const projectNames = [...c.projects.values()].join('、');
    const name = c.label || '未命名连接';
    const open = expanded === c.id;
    const number = targets ? `${targets.length} 把 Key` : '范围未记录';
    return (
      <article key={c.id} data-connection={c.id} className="min-w-0 rounded-lg text-sm">
        <div className="ak-device-row relative grid w-full min-w-0 items-center gap-x-3 gap-y-1 rounded-lg py-3 text-left hover:bg-secondary lg:px-3">
          <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? '' : c.id)}
            className="ak-connection-name truncate text-left font-semibold after:absolute after:inset-0 after:rounded-lg focus-visible:after:outline"
            aria-label={`${name} · ${c.account} · ${c.id}`} title={name}>{name}</button>
          <span className="ak-connection-count whitespace-nowrap text-right">{c.status === 'active' ? number : states[c.status] + (targets?.length ? ' · ' + number : '')}</span>
          <span className="ak-connection-project truncate text-xs text-muted-foreground">{c.account} · {projectNames || '未记录项目'}</span>
          <span className="ak-connection-id text-right font-mono text-xs text-muted-foreground">连接 {c.id.slice(-6)}</span>
          <span className="ak-connection-time hidden text-xs text-muted-foreground md:block">{c.recent ? '最近使用 ' + formatKeyDateTime(c.recent) : '暂无使用记录'}</span>
          <ChevronDown size={16} aria-hidden="true" className={open ? 'rotate-180' : ''} />
        </div>
        {open && (
          <div className="grid min-w-0 gap-2 px-2 pb-4 [overflow-wrap:anywhere] lg:px-3">
            <p>{name} · {c.account} · 连接编号 {c.id}</p>
            <p>关联项目　{projectNames || '未记录'}</p>
            <p>最近使用　{c.recent ? formatKeyDateTime(c.recent) : '暂无记录'} · 接入于 {formatKeyDateTime(c.createdAt)}</p>
            {c.expiresAt && <p>连接到期　{formatKeyDateTime(c.expiresAt)}</p>}
            {targets && targets.length > 0 && <div>
              {c.status !== 'active' && <p>连接已失效，关联的项目 Key 可能仍可用。</p>}
              <p>断开会同时吊销 {number}，包括未吊销的过期 Key。</p>
              <ul className="mt-1 max-h-32 overflow-y-auto text-xs text-muted-foreground">
                {targets.map(t => <li key={JSON.stringify([t.projectId, t.keyId])}>{t.projectName || t.projectId} · {t.projectId} · {t.keyId}</li>)}
              </ul>
            </div>}
            {c.status === 'active' && !targets && <p>此站点没有返回完整影响范围，暂不能从这里断开。{!devices.personal && '可逐把核对 Key。'}</p>}
            <div className="flex flex-wrap items-center gap-3 pt-1">
              {!devices.personal && onKeys && <Button type="button" variant="secondary" className={control} onClick={() => onKeys(c.id)}>查看关联 Key</Button>}
              {targets && c.status !== 'revoked' && needsAttention(c) && (
                <ConfirmAction sheet={mobile} disabled={disabled || devices.locked}
                  title={`断开${name}？`} scopeKey={JSON.stringify([c.id, c.account, c.label, targets])}
                  description={<div className="space-y-2 [overflow-wrap:anywhere]">
                    <p>{c.account} · {c.id}</p>
                    <p>将停止这份连接在所有工作区的使用，同时吊销 {number}。其他连接和成员的项目授权保留。</p>
                    {targets.length > 0 && <ul className="max-h-36 overflow-y-auto">
                      {targets.map(t => <li key={JSON.stringify([t.projectId, t.keyId])}>{t.projectName || t.projectId} · {t.projectId} · {t.keyId}</li>)}
                    </ul>}
                    <p>此操作不能撤销。</p>
                  </div>}
                  confirmLabel="确认断开" onConfirm={() => devices.perform({ kind: 'disconnect', connection: c })}
                  trigger={<Button type="button" className={`${control} text-destructive`} variant="outline">断开此连接</Button>} />
              )}
            </div>
          </div>
        )}
      </article>
    );
  };
  return <section aria-label="设备连接" className="grid min-w-0 gap-2 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-3 py-2">
      <Button type="button" variant="secondary" className={control} onClick={() =>
        void copyInstruction(checkPrompt, '已复制核对说明。交给要查的设备上的 Agent，对照项目和设备全名。')}>让 Agent 核对</Button>
      <Button type="button" variant="secondary" className={control} onClick={() =>
        void copyInstruction(prompt, '已复制接入说明，不含 Key。交给新设备上的 Agent 即可。')}><Copy />换设备接入</Button>
    </div>
    {copied && <p role="status" className="select-all [overflow-wrap:anywhere]">{copied}</p>}
    {devices.failed ? <p role="alert">读取设备连接失败，仍可查询 Key。<Button type="button" variant="secondary" className={control} onClick={onRefresh}>重新读取</Button></p>
      : !devices.directory ? <p role="status"><Loader2 className="mr-2 inline animate-spin" />正在读取设备连接…</p>
      : <>
        {!rows.length && <p>{devices.personal ? (query ? '未找到符合条件的设备。' : '当前账号还没有设备连接。')
          : '没有符合条件的连接。手动签发的 Key 可能未记录设备，可回到 Key 列表核对。'}</p>}
        {current.map(renderRow)}
        {retired.length > 0 && <Button type="button" variant="ghost" className={`justify-self-start ${control}`} aria-expanded={history}
          onClick={() => setHistory(!history)}>{history ? '收起' : '查看'}已失效的连接 · {retired.length}</Button>}
        {history && retired.map(renderRow)}
        {!devices.personal && onUntracked && (untracked ?? 0) > 0 && <Button type="button" variant="secondary" className={`mt-1 justify-self-start ${control}`}
          onClick={onUntracked}>查看未记录设备的 Key · {untracked}</Button>}
      </>}
  </section>;
}

type Account = { id: string; name: string; status: string; projectIds: string[] };

export function ClaimLegacyKey({ entry, devices, disabled, mobile }: {
  entry: AgentKeyCatalogEntry; devices: Devices; disabled: boolean; mobile: boolean;
}) {
  const [picker, setPicker] = useState<{ loading?: boolean; error?: string; users?: Account[] }>();
  const [userId, setUserId] = useState('');
  const user = picker?.users?.find(u => u.id === userId);
  async function load() {
    setUserId(''); setPicker({ loading: true });
    try {
      const data = await apiRequest<{ users: Account[]; unclaimed: Array<{ projectId: string; id: string }> }>('/api/identity/connections');
      if (!data.unclaimed.some(item => item.projectId === entry.projectId && item.id === entry.id)) {
        setPicker({ error: '该 Key 的归属已变化，请重新读取列表。' });
        return;
      }
      setPicker({ users: data.users.filter(u => u.status === 'active' && u.projectIds.includes(entry.projectId!)) });
    } catch { setPicker({ error: '读取原账号失败，请重试。' }); }
  }
  return <div className="grid min-w-0 gap-3 py-1">
    {!picker?.users ? <>
      {picker?.error && <p role="alert">{picker.error}</p>}
      <Button type="button" className={`justify-self-start ${control}`} variant="secondary" disabled={disabled || devices.locked || picker?.loading}
        onClick={() => void load()}>{picker?.loading ? '正在核对…' : '核对归属'}</Button>
    </> : <>
      <p>仅选择已确认使用该 Key 且已获此项目授权的账号。无法确认时请保留现状。</p>
      <select value={userId} aria-label="选择原账号" onChange={e => setUserId(e.target.value)}
        className="cds-bl-fill min-h-[var(--cds-touch-min)] w-full min-w-0 rounded-lg px-3 text-base lg:min-h-9 lg:text-sm">
        <option value="">{picker.users.length ? '选择原账号' : '没有已获授权的可用账号'}</option>
        {picker.users.map(u => <option key={u.id} value={u.id}>{u.name} · {u.id}</option>)}
      </select>
      <div className="flex flex-wrap gap-3">
        <Button type="button" variant="ghost" className={control} onClick={() => setPicker(undefined)}>取消</Button>
        {user && <ConfirmAction sheet={mobile} disabled={disabled || devices.locked} destructive={false}
          scopeKey={JSON.stringify([agentKeyRowId(entry), user.id])}
          title="确认这把 Key 的归属？" confirmLabel="确认绑定"
          description={`${entry.access.projects[0]?.name || entry.projectId}（${entry.projectId}）的 ${entry.label}（${entry.id}）将绑定给 ${user.name}（${user.id}）。账号停用或项目授权收回时，这把 Key 也会失效。`}
          trigger={<Button type="button" className={control} variant="secondary">绑定原账号</Button>}
          onConfirm={() => devices.perform({ kind: 'claim', entry, user })} />}
      </div>
    </>}
  </div>;
}
