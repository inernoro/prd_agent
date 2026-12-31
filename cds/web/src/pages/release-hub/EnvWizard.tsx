/**
 * 加环境 / 改配置。加环境分三步（叫什么 → 怎么连 → 发完怎么确认），改配置一页填完。
 *
 *   - 能代填的系统先填：简称从环境名取（「南湖证券」→「南湖」），怎么发布从仓库里认，目录、健康检查路径照着同项目已有环境来，要改再改。
 *   - 输入宽容：健康检查地址没写 https:// 自动补上，只写了域名就补上路径；整理后的结果写在输入框下面，看得到最后用的是什么。
 *   - 空着不算填错，只是「下一步」不可点，原因用灰字写在底栏。
 *   - 服务器只能从已登记的里选（连接密钥由 CDS 保管，不在这里填）；管理员可以就地登记一台。
 *   - 新环境一律要另一位成员批准才能发，这条不能在这里关。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { CircleDot } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent } from '@/components/ui/dialog';
import { useCanManageConsole } from '@/components/layout/AppShell';
import { apiRequest } from '@/lib/api';
import { InlineHostCreator } from '@/pages/release-center/InlineHostCreator';
import type { ReleaseStrategy, ReleaseTarget, RemoteHostOption, TargetsResponse } from '@/pages/release-center/types';
import { DEFAULT_RELEASE_SCRIPT_FILE } from '../../../../src/domain/release-script-contract';
import { DialogFoot, DialogHead, PADX, SHEET, Segmented, TXT, calmOpen } from './dialogKit';
import type { HubData, HubEnvironment } from './hubModel';
import { ReleaseMethod } from './ReleaseMethod';

type Kind = 'production' | 'staging' | 'other';
interface Draft { name: string; short: string; group: 'internal' | 'customer'; kind: Kind; hostRef: string; appPath: string; script: string; url: string }
/** 直接交给 POST / PATCH /api/releases/targets 的内容 */
export interface EnvPayload { name: string; [key: string]: unknown }

const SUFFIX = /(股份有限公司|有限公司|集团|证券|银行|保险|科技|医疗|医院|教育|物流|零售|商城|电商|信息|网络|软件)$/;
const DEFAULT_HEALTH_PATH = '/healthz';

/** 简称：去掉常见的行业后缀，取前 2～4 个字（华东银行→华东、北辰物流→北辰） */
export function autoShort(name: string): string {
  const n = name.trim().replace(/\s+/g, '');
  if (!n) return '';
  const core = n.replace(SUFFIX, '') || n;
  return /^[\u4e00-\u9fff]/.test(core) ? core.slice(0, Math.min(4, Math.max(2, core.length))) : core.slice(0, 4);
}

/** 健康检查地址：没写协议补 https://；只写了域名（没有路径）就补上路径；写了路径的照用 */
export function cleanHealthUrl(raw: string, defaultPath = DEFAULT_HEALTH_PATH): string {
  const t = raw.normalize('NFKC').trim();
  if (!t) return '';
  const withScheme = /^[a-z]+:\/\//i.test(t) ? t.replace(/^([a-z]+):\/\//i, (m) => m.toLowerCase()) : `https://${t}`;
  try {
    const url = new URL(withScheme);
    if (url.pathname === '/' && !url.search) url.pathname = defaultPath;
    return url.toString();
  } catch { return withScheme; }
}
export function urlProblem(url: string): string {
  try { return ['http:', 'https:'].includes(new URL(url).protocol) && new URL(url).hostname ? '' : '地址要以 https:// 或 http:// 开头'; } catch { return '地址写成 app.customer.example 这样'; }
}

/** 同项目已有环境用得最多的那个值：新环境多半一样，先代填 */
function common(values: Array<string | undefined>, fallback: string): string {
  const count = new Map<string, number>();
  for (const v of values) if (v) count.set(v, (count.get(v) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
}
function pathOf(url?: string): string | undefined { try { return url ? new URL(url).pathname : undefined; } catch { return undefined; } }

function Label({ children }: { children: ReactNode }): JSX.Element { return <span className={TXT.label}>{children}</span>; }
function Hint({ children, tone = 'muted', ...rest }: { children: ReactNode; tone?: 'muted' | 'warn' } & Record<`data-${string}`, string>): JSX.Element {
  return <span className={`${TXT.meta} ${tone === 'warn' ? 'text-warn' : 'text-muted-foreground'}`} {...rest}>{children}</span>;
}

export function EnvWizard({ data, env, onClose, onSave }: { data: HubData; env?: HubEnvironment; onClose: () => void; onSave: (payload: EnvPayload) => Promise<void> }): JSX.Element {
  const editing = Boolean(env);
  const owner = useCanManageConsole();
  const others = data.environments.filter((e) => e.id !== env?.id);
  const healthPath = common(others.map((e) => pathOf(e.url)), DEFAULT_HEALTH_PATH);
  const hasPrimary = (kind: Kind) => others.some((e) => e.environment === kind && e.canonical);
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<Draft>({
    name: env?.name ?? '', short: env?.short ?? '', group: env?.group ?? (hasPrimary('production') ? 'customer' : 'internal'),
    kind: env?.environment ?? (!hasPrimary('production') ? 'production' : !hasPrimary('staging') ? 'staging' : 'other'),
    hostRef: env?.hostRef ?? '', appPath: env?.appPath ?? common(others.map((e) => e.appPath), ''),
    script: env?.script || common(others.filter((e) => e.mode === 'project-script').map((e) => e.script), DEFAULT_RELEASE_SCRIPT_FILE), url: env?.url ?? '',
  });
  /* 新环境怎么发布：从仓库里认，不再固定用一个不一定存在的脚本 */
  const [strategy, setStrategy] = useState<ReleaseStrategy | undefined>();
  const [hosts, setHosts] = useState<RemoteHostOption[] | null>(null);
  const [target, setTarget] = useState<ReleaseTarget | undefined>();
  const [hostError, setHostError] = useState('');
  /* 简称没动过就一直跟着环境名走 */
  const [shortTouched, setShortTouched] = useState(editing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const projectId = data.project.id; const editId = env?.id;
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await apiRequest<TargetsResponse>(`/api/releases/targets?project=${encodeURIComponent(projectId)}`);
        /* 成员只看得到项目已经在用的服务器；管理员看得到全部 */
        const all = owner ? await apiRequest<{ hosts: Array<RemoteHostOption & { sshPrivateKeyFingerprint?: string }> }>('/api/cds-system/remote-hosts').then((r) => r.hosts).catch(() => []) : [];
        if (!alive) return;
        const list = [...new Map([...res.remoteHosts, ...all].map((h) => [h.id, h])).values()].filter((h) => h.isEnabled || h.id === env?.hostRef);
        setHosts((had) => [...new Map([...list, ...(had ?? [])].map((h) => [h.id, h])).values()]);
        setTarget(res.targets.find((t) => t.id === editId));
        setDraft((d) => (d.hostRef || list.length !== 1 ? d : { ...d, hostRef: list[0].id }));
      } catch (err) { if (alive) { setHosts([]); setHostError(err instanceof Error ? err.message : String(err)); } }
    })();
    return () => { alive = false; };
  }, [projectId, editId, owner, env?.hostRef]);

  const short = shortTouched ? draft.short : autoShort(draft.name);
  const url = cleanHealthUrl(draft.url, healthPath);
  const host = hosts?.find((h) => h.id === draft.hostRef);
  const scriptEditable = editing && env!.mode === 'project-script';
  const advanced = `/release-center/advanced?${new URLSearchParams({ project: projectId, section: 'config', ...(env ? { target: env.id } : {}) })}`;
  /* 空着不算错（只是不能下一步）；写了但用不了才提示 */
  const problems = [
    !draft.name.trim() ? '先填环境名' : '',
    !draft.hostRef ? '先选一台服务器' : !draft.appPath.trim() ? '先填站点目录' : !/^\/.+/.test(draft.appPath.trim()) ? '站点目录要写完整路径，例如 /opt/shop' : scriptEditable && !draft.script.trim() ? '先填发布脚本' : !editing && !strategy ? '先选怎么发布' : strategy?.mode === 'project-script' && !strategy.scriptFile?.trim() ? '先填脚本路径' : '',
    !url ? '先填健康检查地址' : urlProblem(url),
  ];
  const stepProblem = problems[step];
  const field = 'h-9 w-full rounded-md border border-input bg-background px-3 text-sm max-sm:h-[3.25rem] max-sm:text-[1.1765rem]';
  const kindTaken = draft.group === 'internal' && (!editing || draft.kind !== env!.environment) && hasPrimary(draft.kind);
  const sections = [
    <div key="0" className="flex flex-col gap-4">
      <label className="flex flex-col gap-1.5"><Label>环境名</Label><input autoFocus={!editing} className={field} value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder="例如 南湖证券" /></label>
      <label className="flex flex-col gap-1.5">
        <Label>简称（矩阵和分波里用，最多 4 个字）</Label>
        <input className={field} maxLength={4} value={short} onChange={(e) => { setShortTouched(true); set('short', e.target.value); }} placeholder="南湖" data-wizard-short={short} />
        {!shortTouched && short ? <Hint>按环境名自动取的，可以改</Hint> : null}
      </label>
      <div className="flex flex-col gap-1.5">
        <Label>归到</Label>
        <Segmented label="归到" value={draft.group} onChange={(g) => set('group', g)} options={[{ value: 'internal', label: '内部' }, { value: 'customer', label: '客户' }]} />
      </div>
      {draft.group === 'internal' ? (
        <div className="flex flex-col gap-1.5">
          <Label>做什么用</Label>
          <Segmented label="做什么用" value={draft.kind} onChange={(k) => set('kind', k)} options={[{ value: 'production', label: '生产' }, { value: 'staging', label: '预发' }, { value: 'other', label: '其他' }]} />
          {kindTaken ? <Hint>已经有一个这类的主环境，这个会作为另一个加进来，不影响默认发到哪。</Hint> : draft.kind === 'production' ? <Hint>这是自己的线上，点「发布」默认发到它。</Hint> : null}
        </div>
      ) : null}
    </div>,
    <div key="1" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label>服务器（连接密钥由 CDS 保管）</Label>
        {hosts === null ? <Hint>正在读取已登记的服务器…</Hint> : hosts.length ? (
          <select className={field} aria-label="服务器" value={draft.hostRef} onChange={(e) => set('hostRef', e.target.value)} data-wizard-host={draft.hostRef}>
            <option value="">选一台</option>
            {draft.hostRef && !host ? <option value={draft.hostRef}>{env?.host || '当前这台'}（登记信息读不到）</option> : null}
            {hosts.map((h) => <option key={h.id} value={h.id}>{h.name} · {h.sshUser}@{h.host}{h.sshPort !== 22 ? `:${h.sshPort}` : ''}</option>)}
          </select>
        ) : <Hint tone="warn">{hostError ? `读不到服务器：${hostError}` : owner ? '还没有登记过服务器，在下面加一台。' : '这个项目还没有用过的服务器，请管理员先登记一台。'}</Hint>}
        {owner && hosts !== null ? <InlineHostCreator defaultOpen={!hosts.length} onCreated={(created) => { setHosts((had) => [...(had ?? []).filter((h) => h.id !== created.id), created]); set('hostRef', created.id); }} /> : null}
      </div>
      <label className="flex flex-col gap-1.5"><Label>站点目录（服务器上这个项目的 Git 仓库）</Label><input className={`${field} cds-ident`} value={draft.appPath} onChange={(e) => set('appPath', e.target.value)} placeholder="/opt/shop" autoCapitalize="none" spellCheck={false} /></label>
      {scriptEditable ? (
        <label className="flex flex-col gap-1.5"><Label>发布脚本（仓库里的路径，执行前核对哈希）</Label><input className={`${field} cds-ident`} value={draft.script} onChange={(e) => set('script', e.target.value)} autoCapitalize="none" spellCheck={false} /></label>
      ) : null}
      {!editing ? <ReleaseMethod projectId={projectId} branch={data.project.mainBranch} value={strategy} onChange={setStrategy} /> : null}
      <Hint>{editing ? '换别的发布方式去' : '要改构建命令、Compose 项目名这些细项，加完去'}<Link to={advanced} className="mx-1 text-primary hover:underline" data-action="wizard-advanced">发布配置</Link>{editing ? '里改。' : '里调。'}</Hint>
    </div>,
    <div key="2" className="flex flex-col gap-4">
      <label className="flex flex-col gap-1.5">
        <Label>健康检查地址（发完请求它确认起来了，也用来做 24 小时监测）</Label>
        <input className={`${field} cds-ident`} value={draft.url} onChange={(e) => set('url', e.target.value)} placeholder="shop.customer.example" inputMode="url" autoCapitalize="none" spellCheck={false} />
        {url && problems[2] ? <Hint tone="warn">{problems[2]}</Hint> : url ? <Hint data-wizard-url={url}>发完会请求 <span className="break-all font-mono text-foreground">{url}</span></Hint> : <Hint>只写域名就行，路径按同项目其他环境补 {healthPath}</Hint>}
        {/^http:\/\//.test(url) ? (
          <span className="flex flex-wrap items-center gap-2">
            <Hint tone="warn">http 不加密，只建议内网用</Hint>
            <Button variant="outline" size="sm" className="h-7 max-sm:h-11" onClick={() => set('url', url.replace(/^http:/, 'https:'))} data-action="wizard-fix-url">改成 https://</Button>
          </span>
        ) : null}
      </label>
      <Hint>{editing ? (env!.approval ? '发布前要另一位成员批准。' : '这个环境发布不需要审批。') : '加进来后，每次发布都要另一位成员批准。'}{editing ? <Link to={`/release-center/advanced?${new URLSearchParams({ project: projectId, section: 'trace', target: env!.id })}`} className="ml-1 text-primary hover:underline">审批设置</Link> : null}</Hint>
    </div>,
  ];
  const titles = ['叫什么', '怎么连', '发完怎么确认'];
  const save = async () => {
    setSaving(true); setError('');
    const kind: Kind = draft.group === 'customer' && !editing ? 'production' : draft.kind;
    const moved = host && (!editing || host.id !== env!.hostRef);
    const payload: EnvPayload = {
      name: draft.name.trim(), shortName: (short || draft.name).trim().slice(0, 4), audience: draft.group, environment: kind,
      appPath: draft.appPath.trim(), healthcheckUrl: url,
      ...(moved ? { privateKeyRef: host.id, host: host.host, port: host.sshPort, user: host.sshUser } : {}),
      ...(editing && kind === env!.environment ? {} : { isCanonical: draft.group === 'internal' && !hasPrimary(kind) }),
      ...(!editing ? { projectId, strategy }
        : scriptEditable && draft.script.trim() !== env!.script ? { strategy: { ...target?.strategy, mode: 'project-script', scriptFile: draft.script.trim() } } : {}),
    };
    try { await onSave(payload); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); setSaving(false); }
  };
  /* 底栏左边：只写「为什么不能下一步」，灰字；填了用不了的原因已经写在输入框下面 */
  const footNote = error || (editing ? problems.find(Boolean) : stepProblem) || '';
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={editing ? calmOpen : undefined}
        className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-lg sm:!top-[10dvh] sm:!translate-y-0`} style={{ width: 'calc(100% - 1rem)', maxHeight: 'round(down, min(88dvh, 44rem), 1px)' }}>
        <DialogHead title={editing ? `修改配置 · ${env!.name}` : '加环境'}
          desc={editing ? undefined : `第 ${step + 1} 步，共 3 步 · ${titles[step]}`}
          sub={editing ? undefined : (
            <ol className="mt-1 grid grid-cols-3 gap-1" aria-label="步骤">
              {titles.map((t, i) => <li key={t} aria-current={i === step ? 'step' : undefined} aria-label={`${i + 1} ${t}`} className={`h-1 rounded-full ${i <= step ? 'bg-foreground/60' : 'bg-[hsl(var(--hairline-strong))]'}`} />)}
            </ol>
          )} />
        <DialogBody className={`flex flex-col gap-5 py-4 ${PADX}`} data-env-wizard={editing ? 'edit' : step}>
          {editing ? sections.map((s, i) => <section key={i} aria-label={titles[i]} className="flex flex-col gap-3"><h3 className={TXT.label}>{titles[i]}</h3>{s}</section>) : sections[step]}
        </DialogBody>
        <DialogFoot>
          <span className={`min-w-0 ${TXT.meta} ${error ? 'text-bad' : 'text-muted-foreground'}`} role="status">{footNote}</span>
          <span className="flex gap-2 max-sm:w-full">
            {!editing && step > 0 ? <Button variant="ghost" className="max-sm:h-[3.25rem]" onClick={() => setStep(step - 1)}>上一步</Button> : <Button variant="ghost" className="max-sm:h-[3.25rem]" onClick={onClose}>取消</Button>}
            {!editing && step < 2 ? <Button className="max-sm:h-[3.25rem] max-sm:flex-1 max-sm:rounded-xl max-sm:text-[1.1rem]" disabled={Boolean(stepProblem)} onClick={() => setStep(step + 1)} data-action="wizard-next">下一步</Button>
              : <Button className="max-sm:h-[3.25rem] max-sm:flex-1 max-sm:rounded-xl max-sm:text-[1.1rem]" disabled={saving || problems.some(Boolean)} onClick={() => void save()} data-action="wizard-save">
                {saving ? <><CircleDot className="animate-spin [animation-timing-function:steps(12,end)]" />{editing ? '正在保存…' : '正在加入…'}</> : editing ? '保存' : '加入'}
              </Button>}
          </span>
        </DialogFoot>
      </DialogContent>
    </Dialog>
  );
}
