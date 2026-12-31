/**
 * 接上正式环境：一页填四样（网站地址、服务器、目录、怎么发布），接完当场检查连没连通。
 *
 *   - 只问真的不知道的：名字默认「正式环境」，目录按仓库名代填，怎么发布从仓库里认。预发、客户环境走「加环境」。
 *   - 接完马上连一次服务器，逐项说通没通；没通的写清缺什么、怎么补，改完原地再查，不用重来。
 *   - 审批规则不在这里放开：每次发布仍要另一位成员批准，接的时候就说清，不等点了发布才发现。
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, CircleDot, Copy, Minus, Plug, Rocket, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent } from '@/components/ui/dialog';
import { useCanManageConsole } from '@/components/layout/AppShell';
import { apiRequest } from '@/lib/api';
import { InlineHostCreator } from '@/pages/release-center/InlineHostCreator';
import type { ReleaseStrategy, RemoteHostOption, TargetsResponse } from '@/pages/release-center/types';
import { DialogFoot, DialogHead, PADX, SHEET, TXT, calmOpen } from './dialogKit';
import { cleanHealthUrl, urlProblem, type EnvPayload } from './EnvWizard';
import { mainCandidate, type HubData, type PreflightEnv } from './hubModel';
import { ReleaseMethod } from './ReleaseMethod';

type Item = PreflightEnv['items'][number];
interface CheckRow { id: string; title: string; state: 'ok' | 'bad' | 'skip'; text: string; command?: string }

/** 服务器回来的原话太长也看不懂：认得的说成人话，认不得的去掉外壳照抄一句 */
export function plainReason(id: string, raw: string, dir: string): string {
  if (/No such file or directory/i.test(raw) && id === 'repo') return `服务器上还没有 ${dir} 这个目录`;
  if (/not a git repository/i.test(raw)) return `${dir} 在，但不是 Git 仓库`;
  if (/Permission denied|authentication|publickey/i.test(raw)) return '服务器拒绝登录。多半是公钥还没加到服务器上，或者用户名不对';
  if (/ECONNREFUSED|Connection refused/i.test(raw)) return '服务器拒绝连接。看看 SSH 端口对不对、有没有开';
  if (/ETIMEDOUT|timed? ?out|EHOSTUNREACH|ENETUNREACH/i.test(raw)) return '连不上，超时了。看看服务器开没开机、防火墙有没有放行 CDS';
  if (/ENOTFOUND|resolve host/i.test(raw)) return '找不到这台服务器，看看地址写对没有';
  return raw.replace(/ssh exec exit=\d+( \(no output captured\))?/g, '服务器上执行检查没通过').replace(/-{3} std(out|err)\(tail\) -{3}/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

/** 发布前检查有十几项，接上时只关心四件事；没归进来又会拦住发布的，单独列出来，不藏 */
export function connectChecks(items: Item[], ctx: { branch: string; repo: string; dir: string }): CheckRow[] {
  const groups: Array<[string, string, string[]]> = [
    ['ssh', '连得上服务器', ['ssh']],
    ['repo', '目录里是这个项目的仓库', ['remote-repository']],
    ['method', '发布方式能用', ['release-script', 'scripts', 'deploy-command']],
    ['version', `${ctx.branch} 有能发的版本`, ['version', 'branch', 'commit', 'artifact', 'release-ci']],
  ];
  const known = new Set(groups.flatMap(([, , ids]) => ids));
  const repoBad = items.some((i) => i.id === 'remote-repository' && i.status === 'fail');
  const rows = groups.map(([id, title, ids]): CheckRow => {
    const mine = items.filter((i) => ids.includes(i.id));
    const bad = mine.find((i) => i.status === 'fail');
    /* 目录都不对，在里面找脚本当然找不到：不算成另一个问题 */
    if (bad && bad.id === 'scripts' && repoBad) return { id, title, state: 'skip', text: '目录对了才能查这一项' };
    if (bad) return { id, title, state: 'bad', text: plainReason(id, bad.message, ctx.dir), ...(id === 'repo' && ctx.repo ? { command: `git clone https://github.com/${ctx.repo}.git ${ctx.dir}` } : {}) };
    return mine.length ? { id, title, state: 'ok', text: '' } : { id, title, state: 'skip', text: '服务器通了才能查这一项' };
  });
  return [...rows, ...items.filter((i) => i.status === 'fail' && i.blocking && !known.has(i.id)).map((i): CheckRow => ({ id: i.id, title: i.label, state: 'bad', text: i.message }))];
}

export function ConnectProd({ data, onSave, onClose, onRelease }: {
  data: HubData;
  /** 保存；给了 id 是改刚接的那个。返回环境 id */
  onSave: (payload: EnvPayload, id?: string) => Promise<string>;
  onClose: () => void; onRelease: (envId: string, commit: string) => void;
}): JSX.Element {
  const owner = useCanManageConsole();
  const { project } = data;
  const [url, setUrl] = useState('');
  const [hosts, setHosts] = useState<RemoteHostOption[] | null>(null);
  const [hostRef, setHostRef] = useState('');
  const [dir, setDir] = useState(`/opt/${(project.repo.split('/').pop() || project.id).toLowerCase()}`);
  const [strategy, setStrategy] = useState<ReleaseStrategy | undefined>();
  const [envId, setEnvId] = useState('');
  const [page, setPage] = useState<'form' | 'checks'>('form');
  const [checks, setChecks] = useState<CheckRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  /* 默认访问首页：每个网站都有，不猜 /healthz 这种不一定存在的地址，免得发成了却被判失败 */
  const health = cleanHealthUrl(url, '/');
  const host = hosts?.find((h) => h.id === hostRef);
  const commit = mainCandidate(data)?.sha ?? '';

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await apiRequest<TargetsResponse>(`/api/releases/targets?project=${encodeURIComponent(project.id)}`);
        /* 成员只看得到项目已经在用的服务器；管理员看得到全部 */
        const every = owner ? await apiRequest<{ hosts: RemoteHostOption[] }>('/api/cds-system/remote-hosts').then((r) => r.hosts).catch(() => []) : [];
        if (!alive) return;
        const list = [...new Map([...res.remoteHosts, ...every].map((h) => [h.id, h])).values()].filter((h) => h.isEnabled);
        setHosts(list); if (list.length === 1) setHostRef((had) => had || list[0].id);
      } catch (err) { if (alive) { setHosts([]); setError(`读不到服务器：${err instanceof Error ? err.message : String(err)}`); } }
    })();
    return () => { alive = false; };
  }, [project.id, owner]);

  const problem = !health ? '先填网站地址' : urlProblem(health) || (!hostRef ? '先选一台服务器' : !/^\/.+/.test(dir.trim()) ? '目录要写完整路径，例如 /opt/shop' : !strategy ? '先选怎么发布'
    : strategy.mode === 'project-script' && !strategy.scriptFile?.trim() ? '先填脚本路径' : '');

  const check = useCallback(async (id: string) => {
    setChecks(null); setError('');
    if (!commit) { setChecks(connectChecks([{ id: 'version', label: '版本', status: 'fail', message: `${project.mainBranch} 还没在 CDS 上跑起来，部署后再来检查`, blocking: true }], { branch: project.mainBranch, repo: project.repo, dir })); return; }
    try {
      const res = await apiRequest<{ environments: PreflightEnv[] }>('/api/releases/orders/preflight', { method: 'POST', body: { projectId: project.id, commit, envIds: [id] } });
      setChecks(connectChecks(res.environments[0]?.items ?? [], { branch: project.mainBranch, repo: project.repo, dir }));
    } catch (err) { setChecks([]); setError(err instanceof Error ? err.message : String(err)); }
  }, [commit, dir, project.id, project.mainBranch, project.repo]);

  const save = async () => {
    if (!host || !strategy) return;
    setBusy(true); setError('');
    try {
      const id = await onSave({
        name: '正式环境', shortName: '正式', audience: 'internal', environment: 'production', isCanonical: true, projectId: project.id,
        privateKeyRef: host.id, host: host.host, port: host.sshPort, user: host.sshUser, appPath: dir.trim(), healthcheckUrl: health, strategy,
      }, envId || undefined);
      setEnvId(id); setPage('checks'); await check(id);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    setBusy(false);
  };
  const bad = checks?.filter((c) => c.state === 'bad') ?? [];
  const passed = Boolean(checks?.length) && !bad.length;
  const field = 'h-10 w-full rounded-md border border-input bg-background px-3 text-sm max-sm:h-[3.25rem] max-sm:text-[1.1765rem]';
  const big = 'max-sm:h-[3.25rem] max-sm:flex-1 max-sm:rounded-xl max-sm:text-[1.1rem]';

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={page === 'form' ? undefined : calmOpen}
        className={`${SHEET} cds-surface-raised cds-hairline max-w-lg outline-none sm:!top-[8dvh] sm:!translate-y-0`} style={{ width: 'calc(100% - 1rem)', maxHeight: 'round(down, min(88dvh, 48rem), 1px)' }} data-connect-prod={page}>
        {page === 'form' ? (
          <>
            <DialogHead title="接上正式环境" desc={`接一次，以后点一下就能把 ${project.mainBranch} 发过去。`} />
            <DialogBody className={`flex flex-col gap-5 py-4 ${PADX}`}>
              <label className="flex flex-col gap-1.5"><span className={TXT.label}>正式网站的地址</span>
                <input autoFocus className={field} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="shop.example.com" inputMode="url" autoCapitalize="none" spellCheck={false} data-connect-url />
                <span className={`${TXT.meta} text-muted-foreground`}>{health && !urlProblem(health) ? <>发完会打开 <span className="break-all font-mono text-foreground">{health}</span> 确认能访问</> : '写域名就行。有专门的健康检查地址，就把完整地址写上'}</span>
              </label>
              <div className="flex flex-col gap-1.5"><span className={TXT.label}>跑在哪台服务器</span>
                {hosts === null ? <span className={`${TXT.meta} text-muted-foreground`}>正在读取已登记的服务器…</span> : hosts.length ? (
                  <select className={field} aria-label="服务器" value={hostRef} onChange={(e) => setHostRef(e.target.value)} data-connect-host={hostRef}>
                    <option value="">选一台</option>{hosts.map((h) => <option key={h.id} value={h.id}>{h.name}（{h.host}）</option>)}
                  </select>
                ) : <span className={`${TXT.meta} text-warn`}>{owner ? '还没登记过服务器，在下面加一台。' : '这个项目还没有能用的服务器。请系统管理员打开这一页加一台。'}</span>}
                {owner && hosts !== null ? <InlineHostCreator defaultOpen={!hosts.length} onCreated={(h) => { setHosts((had) => [...(had ?? []).filter((x) => x.id !== h.id), h]); setHostRef(h.id); }} /> : null}
              </div>
              <label className="flex flex-col gap-1.5"><span className={TXT.label}>项目放在服务器的哪个目录</span>
                <input className={`${field} cds-ident`} value={dir} onChange={(e) => setDir(e.target.value)} autoCapitalize="none" spellCheck={false} />
                <span className={`${TXT.meta} text-muted-foreground`}>要是这个项目的 Git 仓库。还没有也能先接，检查时会给出要跑的命令</span>
              </label>
              <ReleaseMethod projectId={project.id} branch={project.mainBranch} value={strategy} onChange={setStrategy} />
              {error ? <p role="alert" className={`text-bad ${TXT.meta}`}>{error}</p> : null}
            </DialogBody>
            <DialogFoot>
              <span className={`min-w-0 text-muted-foreground ${TXT.meta}`} role="status">{problem}</span>
              <span className="flex gap-2 max-sm:w-full"><Button variant="ghost" className="max-sm:h-[3.25rem]" onClick={onClose}>取消</Button>
                <Button className={big} disabled={Boolean(problem) || busy} onClick={() => void save()} data-action="connect-save">{busy ? <CircleDot className="animate-spin [animation-timing-function:steps(12,end)]" /> : <Plug />}接上并检查</Button></span>
            </DialogFoot>
          </>
        ) : (
          <>
            <DialogHead title={!checks ? '正在连正式环境' : passed ? '接上了' : '还差一点'} desc={!checks ? '登录服务器看一遍，不会改任何东西。' : passed ? `可以把 ${project.mainBranch} 发过去了。` : `已经保存。补好下面 ${bad.length || 1} 项再检查一次就能发。`} />
            <DialogBody className={`flex flex-col gap-4 py-4 ${PADX}`}>
              <ul className="flex flex-col divide-y divide-[hsl(var(--hairline))]" aria-busy={!checks}>
                {(checks ?? connectChecks([], { branch: project.mainBranch, repo: '', dir })).map((c) => (
                  <li key={c.id} className="flex min-w-0 items-start gap-3 py-3" data-connect-check={checks ? c.state : 'loading'} data-check-id={c.id}>
                    <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full [&>svg]:h-3 [&>svg]:w-3 ${!checks || c.state === 'skip' ? 'bg-[hsl(var(--surface-sunken))] text-muted-foreground' : c.state === 'ok' ? 'bg-ok-soft text-ok' : 'bg-bad-soft text-bad'}`} aria-hidden>
                      {!checks ? <CircleDot className="animate-spin [animation-timing-function:steps(12,end)]" /> : c.state === 'ok' ? <Check /> : c.state === 'bad' ? <X /> : <Minus />}</span>
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className={TXT.body}>{c.title}</span>
                      {checks && c.text ? <span className={`break-words ${c.state === 'bad' ? '' : 'text-muted-foreground'} ${TXT.meta}`}>{c.text}</span> : null}
                      {c.command ? (
                        <span className="flex min-w-0 flex-col gap-1"><span className={`text-muted-foreground ${TXT.meta}`}>目录还没有的话，在服务器上跑一次：</span>
                          <span className="flex min-w-0 items-center gap-2 rounded-md bg-[hsl(var(--surface-sunken))] py-1 pl-3 pr-1"><code className="min-w-0 flex-1 break-all text-xs max-sm:text-[0.875rem]">{c.command}</code>
                            <Button variant="ghost" size="sm" className="max-sm:h-11" onClick={() => { void navigator.clipboard?.writeText(c.command!).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 2000); }).catch(() => undefined); }}><Copy />{copied ? '已复制' : '复制'}</Button></span></span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
              {error ? <p role="alert" className={`text-bad ${TXT.meta}`}>检查没跑完：{error}</p> : null}
              {passed ? <p className={`rounded-xl bg-[hsl(var(--surface-sunken))] px-3.5 py-3 ${TXT.meta}`} data-connect-approval>正式环境每次发布都要另一位成员批准：你点发布，对方在这一页批准，然后才开始。</p> : null}
            </DialogBody>
            <DialogFoot>
              <Button variant="ghost" className="max-sm:h-[3.25rem]" disabled={!checks} onClick={() => setPage('form')} data-action="connect-back">改设置</Button>
              <span className="flex gap-2 max-sm:flex-1">
                {passed ? <><Button variant="ghost" className="max-sm:h-[3.25rem]" onClick={onClose}>先不发</Button><Button className={big} onClick={() => onRelease(envId, commit)} data-action="connect-release"><Rocket />发布 {project.mainBranch}</Button></>
                  : <Button className={big} disabled={!checks} onClick={() => void check(envId)} data-action="connect-recheck">再检查一次</Button>}
              </span>
            </DialogFoot>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
