import { useEffect, useState } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { ApiError, apiRequest } from '@/lib/api';
import { useSettingsSessionState } from '../useSettingsSessionState';

type Environment = 'preview' | 'production';
type Project = { id: string; name: string };
type Config = {
  clientId: string;
  hasSecret: boolean;
  enabled: boolean;
  version: string;
  source: 'dashboard' | 'environment' | 'none';
  callback: string;
  registered: boolean;
};
const labels = { preview: '分支预览', production: '正式环境' };
const field = 'cds-bl-fill mt-1.5 block w-full min-w-0 min-h-11 rounded-lg px-3 text-sm';

export function GoogleLoginSettings({ projects }: { projects: Project[] }): JSX.Element {
  const [selected, setSelected] = useState(() => projects.find(p => p.id === 'prd-agent')?.id
    ?? (projects.length === 1 ? projects[0].id : ''));
  const [environment, setEnvironment] = useState<Environment>('preview');
  const project = projects.find(p => p.id === selected);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('setupGoogle') === '1') {
      document.getElementById('cds-google-login')?.scrollIntoView({ block: 'start' });
    }
  }, []);
  return <section id="cds-google-login" aria-labelledby="google-identity-title" className="cds-bl-card min-w-0 scroll-mt-4 space-y-4 p-4 text-sm">
    <div className="space-y-1">
      <h2 id="google-identity-title" className="text-base font-medium">CDSIdentity · Google 登录</h2>
      <p className="text-muted-foreground">用户须先在已有 MAP 账号中绑定 Google。新分支沿用项目的预览凭据。</p>
    </div>
    <div className="grid min-w-0 items-end gap-3 lg:grid-cols-2">
      <label className="min-w-0">适用项目
        <select className={field} value={project?.id ?? ''} onChange={event => setSelected(event.target.value)}>
          <option value="" disabled>选择项目</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
        </select>
      </label>
      <div role="group" aria-label="Google 登录环境" className="flex min-h-11 gap-1 rounded-lg bg-muted p-1">
        {(['preview', 'production'] as const).map(tier => <button key={tier} type="button"
          className={'flex-1 rounded-md px-2 text-sm transition-colors ' +
            (tier === environment ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground hover:text-foreground')}
          aria-pressed={tier === environment} onClick={() => setEnvironment(tier)}>{labels[tier]}</button>)}
      </div>
    </div>
    {project ? <GoogleCredentials key={JSON.stringify([project.id, environment])} project={project} environment={environment} /> : null}
  </section>;
}

function GoogleCredentials({ project, environment }: { project: Project; environment: Environment }) {
  const endpoint = '/api/hosted-sso/google/settings/' + encodeURIComponent(project.id) + '/' + environment;
  const [config, setConfig] = useState<Config | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setMessage('');
    setConfig(null);
    void apiRequest<Config>(endpoint, { signal: controller.signal, retryTransient: false }).then(value => {
      if (!controller.signal.aborted) setConfig(value);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt, endpoint]);
  const reload = () => setAttempt(n => n + 1);
  if (failed) return <div role="alert" className="flex flex-wrap items-center gap-2">
    无法读取 Google 登录配置，请检查管理员登录状态和认证服务。
    <Button type="button" variant="outline" onClick={reload}>重新读取</Button>
  </div>;
  if (!config) return <ContentLoading label="读取 Google 登录配置" variant="rows" />;
  return <CredentialForm key={config.version} config={config} endpoint={endpoint} environment={environment}
    reload={reload} onSaved={setConfig} message={message} setMessage={setMessage} />;
}

function CredentialForm({ config, endpoint, environment, reload, onSaved, message, setMessage }: {
  message: string; setMessage: (value: string) => void;
  config: Config; endpoint: string; environment: Environment; reload: () => void; onSaved: (value: Config) => void;
}) {
  // Drafts never enter browser storage or cross accounts, projects, environments or config versions.
  const key = 'google:' + endpoint + ':' + config.version;
  const [clientId, setClientId] = useSettingsSessionState(key + ':client', config.clientId, value => value !== config.clientId);
  const [secret, setSecret] = useSettingsSessionState(key + ':secret', '', Boolean, { expireTo: () => '' });
  const [enabled, setEnabled] = useSettingsSessionState(key + ':enabled', config.enabled || !config.hasSecret,
    value => value !== config.enabled);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const sameClient = clientId.trim() === config.clientId;
  const keepSecret = sameClient && config.hasSecret;
  const changed = !sameClient || !!secret.trim() || config.enabled !== enabled;
  const ready = !!clientId.trim() && (keepSecret || !!secret.trim());
  const state = !config.hasSecret ? '尚未配置' : !config.enabled ? '已暂停' : config.registered ? '已启用' : '等待站点登记';

  async function copy() {
    try { await navigator.clipboard.writeText(config.callback); setCopied(true); }
    catch { setProblem('复制失败，请选中上方的回调地址手动复制。'); }
  }
  async function save() {
    if (saving || !changed || !ready) return;
    setSaving(true);
    setProblem('');
    setMessage('');
    try {
      const saved = await apiRequest<Config>(endpoint, {
        method: 'PUT', retryTransient: false,
        body: { clientId: clientId.trim(), clientSecret: secret.trim() || undefined, enabled, version: config.version },
      });
      setSecret('');
      setClientId(config.clientId);
      setEnabled(config.enabled);
      onSaved(saved);
      setMessage(!saved.enabled ? labels[environment] + '的 Google 登录已暂停。'
        : saved.registered ? '已保存。登录页会在 30 秒内更新。' : '凭据已保存。完成下方的站点登记后即可使用。');
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setProblem('请在用户菜单用通行密钥验证身份，或重新登录 CDS 系统管理员账号后保存。');
      } else if (error instanceof ApiError && error.status === 409) {
        setProblem('配置已被修改，请重新读取并核对后再保存。');
      } else if (error instanceof ApiError && error.status === 400) {
        setProblem('请检查 Web 应用的 Client ID 和对应的 Client Secret。');
      } else setProblem('无法确认保存结果，请重新读取配置后再决定是否重试。');
    } finally { setSaving(false); }
  }

  return <div className="min-w-0 space-y-4">
    <div>
      <span>Google 授权回调地址</span>
      <div className="mt-1.5 flex min-w-0 items-center gap-2 rounded-lg bg-muted px-3 py-2">
        <code className="min-w-0 flex-1 select-all break-all text-xs">{config.callback}</code>
        <Button type="button" variant="ghost" className="shrink-0 gap-1" onClick={() => void copy()}>
          {copied ? <Check size={15} /> : <Copy size={15} />}{copied ? '已复制' : '复制'}
        </Button>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">在 Google Web 应用的「已获授权的重定向 URI」中填写此地址。两个环境使用相同地址，分别保存凭据。</p>
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="font-medium">{labels[environment]} · {state}</span>
      {config.source === 'environment' ? <span className="text-xs text-muted-foreground">当前读取服务端环境变量，保存后以此页面为准。</span> : null}
    </div>
    {!config.registered ? <p className="text-sm text-muted-foreground">
      {environment === 'preview' ? '该项目尚未启用 MAP 预览登录。请在下方登记项目的登录服务。'
        : '该项目尚未启用 MAP 正式登录。请在下方登记正式站点。'}
    </p> : null}
    <div className="grid min-w-0 gap-3 xl:grid-cols-2">
      <label className="min-w-0">Client ID
        <input className={field} type="text" autoComplete="off" spellCheck={false} disabled={saving}
          placeholder="…apps.googleusercontent.com" value={clientId} onChange={e => { setClientId(e.target.value); setMessage(''); }} />
      </label>
      <label className="min-w-0">Client Secret
        <input className={field} type="password" autoComplete="new-password" disabled={saving}
          placeholder={keepSecret ? '已保存，留空保留原密钥' : '请输入对应的客户端密钥'} value={secret}
          onChange={e => { setSecret(e.target.value); setMessage(''); }} />
      </label>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <label className="inline-flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={enabled} disabled={saving} onChange={e => { setEnabled(e.target.checked); setMessage(''); }} />
        启用{labels[environment]} Google 登录
      </label>
      <Button type="button" className="min-h-11 gap-2" disabled={saving || !changed || !ready} onClick={() => void save()}>
        {saving ? <Loader2 size={15} className="animate-spin" /> : null}{saving ? '正在保存' : '保存 Google 配置'}
      </Button>
    </div>
    {message ? <p role="status">{message}</p> : null}
    {problem ? <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">{problem}
      <Button type="button" variant="outline" onClick={reload}>重新读取</Button>
    </div> : null}
  </div>;
}
