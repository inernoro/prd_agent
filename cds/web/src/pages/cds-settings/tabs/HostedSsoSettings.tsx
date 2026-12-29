import { useEffect, useState } from 'react';
import { GoogleLoginSettings } from './GoogleLoginSettings';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { ApiError, apiRequest } from '@/lib/api';

interface SitePolicy {
  origin: string;
  deniedUserIds: string[];
  suspended?: boolean;
  application?: { callbackPath: string; loginPath: string };
}

interface SiteOption {
  scope?: 'project';
  id: string;
  projectId: string;
  name: string;
  origins: string[];
  clientId: string;
  config: SitePolicy | null;
}

type ProjectOption = {
  id: string;
  name: string;
  profiles: Array<{ id: string; name: string }>;
  policy: { apiProfileId: string; application: NonNullable<SitePolicy['application']>; deniedUserIds: string[]; suspended?: boolean } | null;
};

type Catalog = {
  sites: SiteOption[];
  projects: ProjectOption[];
  users: Array<{ id: string; name: string; username: string }>;
  issuer: string | null;
};
const endpoint = '/api/hosted-sso/sites';

export function HostedSsoSettings(): JSX.Element {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [selected, setSelected] = useState('');
  // The preview can suggest a project, never paths, roles, denied users or a save action.
  const [projectId, setProjectId] = useState(() => new URLSearchParams(window.location.search).get('setupProject') ?? '');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);

  async function load(): Promise<void> {
    setLoading(true);
    try {
      setCatalog(await apiRequest<Catalog>(endpoint));
    } catch (error) {
      setMessage(error instanceof ApiError && (error.status === 401 || error.status === 403)
        ? '请使用 CDS 系统管理员账号登录后确认项目接入。' : '无法读取托管站点，请稍后重试。');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);
  const site = catalog?.sites.find(item => item.id === selected);
  const project = catalog?.projects?.find(item => item.id === projectId);
  useEffect(() => {
    if (project && project.id === new URLSearchParams(window.location.search).get('setupProject')) {
      document.getElementById('cds-setup-project')?.scrollIntoView({ block: 'start' });
    }
  }, [project?.id]);

  return <>
  {catalog?.issuer && catalog.projects?.length ? <GoogleLoginSettings projects={catalog.projects} /> : null}
  <section className="space-y-4 rounded-md border border-border bg-card p-4" aria-label="CDS 托管站点登录">
    <div className="space-y-1">
      <h2 className="font-medium">CDS 托管站点登录</h2>
      <p className="text-sm text-muted-foreground">系统管理员可为项目预览和正式入口分别启用 CDS 登录。正式入口需由个人系统管理员重新登录后授权。</p>
    </div>
    {message ? <p role="status" className="text-sm text-muted-foreground">{message}</p> : null}
    {loading ? <ContentLoading label="读取托管站点" variant="rows" /> : null}
    {!catalog && !loading ? <Button variant="outline" type="button" onClick={() => { setMessage(''); void load(); }}>重试读取</Button> : null}
    {catalog ? <>
      {projectId && !project ? <p role="status">当前账号没有可配置的对应项目，请核对项目或联系系统管理员。</p> : null}
      <label className="block text-sm" id="cds-setup-project">
        项目
        <select className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2"
          value={projectId} onChange={event => { setProjectId(event.target.value); setSelected(''); }}>
          <option value="">选择项目</option>
          {catalog.projects?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {project ? <ProjectPolicyForm key={project.id} project={project} issuer={catalog.issuer} onSaved={load} /> : null}
      {!project ? <>
      <label className="block text-sm">
        正式项目或分支预览
        <select className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2" value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">选择登录站点</option>
          {catalog.sites.filter(item => item.scope === 'project' || !catalog.projects?.find(project => project.id === item.projectId)?.policy).map(item => <option key={item.id} value={item.id}>{item.scope === 'project' ? item.name + '（正式项目）' : item.projectId + ' / ' + item.name}</option>)}
        </select>
      </label>
      {site ? <SitePolicyForm key={site.id} site={site} users={catalog.users} issuer={catalog.issuer} onSaved={load} /> : null}
      </> : null}
    </> : null}
  </section>
  </>;
}

function ProjectPolicyForm({ project, issuer, onSaved }: { project: ProjectOption; issuer: string | null; onSaved: () => Promise<void> }): JSX.Element {
  const [profileId, setProfileId] = useState(project.policy?.apiProfileId ?? (project.profiles.length === 1 ? project.profiles[0].id : ''));
  const [callbackPath, setCallbackPath] = useState(project.policy?.application.callbackPath ?? '/api/v1/auth/cds/callback');
  const [loginPath, setLoginPath] = useState(project.policy?.application.loginPath ?? '/api/v1/auth/cds/start');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const active = Boolean(project.policy && !project.policy.suspended);

  async function save(suspended: boolean): Promise<void> {
    setBusy(true);
    setMessage('');
    try {
      await apiRequest('/api/hosted-sso/projects/' + encodeURIComponent(project.id), { method: 'PUT', body: {
        apiProfileId: profileId, application: { loginPath, callbackPath }, deniedUserIds: project.policy?.deniedUserIds ?? [], suspended,
      } });
      setMessage(suspended ? '该项目的预览 CDS 登录已暂停。' : '项目已获授权。分支预览重新部署登录服务后即可使用。');
      await onSaved();
    } catch (error) {
      setMessage(error instanceof ApiError && (error.status === 401 || error.status === 403)
        ? '请重新登录 CDS 系统管理员账号后再批准。'
        : '无法保存。请核对登录服务和站内路径，然后重试。');
    } finally {
      setBusy(false);
    }
  }

  const input = 'mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2';
  return <div className="space-y-3 rounded-md border border-border p-3 text-sm">
    <p className="text-muted-foreground">{active ? '已开启项目预览登录。' : '请核对登录服务已实现下列路径。批准后重新部署该服务，用户可自行绑定账号。'} 仅适用于「{project.name}」的分支预览，各分支的站内回跳地址由 CDS 管理，Google 回调地址保持固定。</p>
    <label className="block">登录服务
      <select value={profileId} onChange={event => setProfileId(event.target.value)} className={input}>
        <option value="">选择承接 SSO 回调的服务</option>
        {project.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </select>
    </label>
    <label className="block">项目登录入口
      <input value={loginPath} onChange={event => setLoginPath(event.target.value)} placeholder="/api/v1/auth/cds/start" className={input} />
    </label>
    <label className="block">站内回调路径
      <input value={callbackPath} onChange={event => setCallbackPath(event.target.value)} placeholder="/api/v1/auth/cds/callback" className={input} />
    </label>
    {!issuer ? <p className="text-muted-foreground">CDS 身份签发服务尚未就绪，请联系控制面管理员。</p> : null}
    <div className="flex flex-wrap gap-2">
      <Button type="button" disabled={!issuer || !profileId || !loginPath || !callbackPath || busy} onClick={() => { void save(false); }}>
        {active ? '保存项目授权' : '启用项目预览登录'}
      </Button>
      {active ? <Button type="button" variant="outline" disabled={busy} onClick={() => { void save(true); }}>暂停项目预览登录</Button> : null}
    </div>
    {message ? <p role="status" className="text-muted-foreground">{message}</p> : null}
  </div>;
}

function SitePolicyForm({ site, users, issuer, onSaved }: { site: SiteOption; users: Catalog['users']; issuer: string | null; onSaved: () => Promise<void> }): JSX.Element {
  const [origin, setOrigin] = useState(site.config?.origin || site.origins[0] || '');
  const [denied, setDenied] = useState<string[]>(site.config?.deniedUserIds ?? []);
  const [callbackPath, setCallbackPath] = useState(site.config?.application?.callbackPath ?? '');
  const [loginPath, setLoginPath] = useState(site.config?.application?.loginPath ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const origins = [...new Set([...(site.config?.origin ? [site.config.origin] : []), ...site.origins])];

  async function save(suspended: boolean): Promise<void> {
    setBusy(true);
    setMessage('');
    try {
      await apiRequest(`${endpoint}/${encodeURIComponent(site.id)}`, { method: 'PUT', body: {
        origin, suspended, deniedUserIds: denied,
        application: callbackPath && loginPath ? { callbackPath, loginPath } : null,
      } });
      setMessage(suspended ? '站点 CDS 登录已暂停。' : '站点登录配置已保存。');
      await onSaved();
    } catch (error) {
      const forbidden = error instanceof ApiError && error.status === 403;
      if (site.scope === 'project') {
        setMessage(forbidden ? '请重新登录个人系统管理员账号，再保存项目登录授权。'
          : '无法保存。请核对项目正式发布目标的 HTTPS 入口和登录回调路径。');
      } else {
        setMessage(forbidden ? '请使用 CDS 系统管理员账号，并在用户菜单重新验证通行密钥后再保存分支站点。'
          : '无法保存。请核对同域托管入口及项目实现的登录和回调路径。');
      }
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-3">
    <label className="block text-sm">
      CDS 托管入口
      <select className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2" value={origin} onChange={event => setOrigin(event.target.value)}>
        <option value="">{site.scope === 'project' ? '选择正式发布 HTTPS 入口' : '选择已发布的同域 HTTPS 入口'}</option>
        {origins.map(item => <option key={item} value={item}>{item}</option>)}
      </select>
    </label>
    {!issuer ? <p className="text-sm text-muted-foreground">CDS 身份签发服务尚未就绪，请联系控制面管理员。</p> : null}
    {!origins.length ? <p className="text-sm text-muted-foreground">{site.scope === 'project' ? '设置项目正式发布目标的 HTTPS 入口后即可登记。' : '发布与 CDS 同注册域的独立 HTTPS 主机后即可登记。'}</p> : null}
    <fieldset disabled={busy} className="space-y-1 rounded-md border border-border p-3 text-sm">
      <legend className="px-1">限制以下 CDS 账号通过此站点授权</legend>
      {users.map(user => <label key={user.id} className="flex min-h-8 items-center gap-2">
        <input type="checkbox" checked={denied.includes(user.id)} onChange={event => setDenied(previous => event.target.checked ? [...previous, user.id] : previous.filter(id => id !== user.id))} />
        <span>{user.name} ({user.username})</span>
      </label>)}
    </fieldset>
    {issuer ? <details className="space-y-3 rounded-md border border-border p-3 text-sm">
      <summary className="cursor-pointer font-medium">项目登录登记</summary>
      <p className="break-all text-muted-foreground">签发方 {issuer}</p>
      <p className="break-all text-muted-foreground">客户端标识 {site.clientId}</p>
      <label className="block">站内回调路径
        <input value={callbackPath} onChange={event => setCallbackPath(event.target.value)} placeholder="/auth/cds/callback" className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2" />
      </label>
      <label className="block">项目登录入口
        <input value={loginPath} onChange={event => setLoginPath(event.target.value)} placeholder="/api/v1/auth/cds/start" className="mt-1 block min-h-11 w-full rounded-md border border-border bg-background px-2" />
      </label>
    </details> : null}
    <div className="flex flex-wrap gap-2">
      <Button type="button" disabled={!origin || !issuer || !callbackPath || !loginPath || busy} onClick={() => { void save(false); }}>{site.config && !site.config.suspended ? '保存站点授权' : '启用 CDS 登录'}</Button>
      {site.config && !site.config.suspended ? <Button type="button" variant="outline" disabled={busy} onClick={() => { void save(true); }}>暂停 CDS 登录</Button> : null}
    </div>
    {message ? <p role="status" className="text-sm text-muted-foreground">{message}</p> : null}
  </div>;
}
