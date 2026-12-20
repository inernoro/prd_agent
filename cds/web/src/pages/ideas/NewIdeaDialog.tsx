import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type { IdeaConnectStatus } from '../../../../src/shared/idea-flow';
import {
  connectCommand, deriveName, ideaError, ideasPath, newRequestId, projectLabel, sendIdeaCommand, tidy, type IdeaProject,
} from './ideas-ui';

type Created = { projectId: string; ideaId: string; name: string };

function Stepper({ step }: { step: 1 | 2 }): JSX.Element {
  return <span className="mt-1 flex gap-1.5" aria-label={`第 ${step} 步，共 2 步`}>
    {[1, 2].map(n => <i key={n} className={cn('block h-1 w-6 rounded-full', n <= step ? 'bg-primary' : 'bg-muted')} />)}
  </span>;
}

function Row({ state, children }: { state: 'ok' | 'go' | 'wait' | 'bad'; children: React.ReactNode }): JSX.Element {
  return <li className={cn('flex items-center gap-2 text-[0.8125rem]', state === 'ok' ? 'text-foreground' : state === 'bad' ? 'text-bad' : 'text-muted-foreground')}>
    <span className={cn('flex size-[1.125rem] shrink-0 items-center justify-center rounded-full border-[0.09375rem]',
      state === 'ok' ? 'border-ok bg-ok text-card' : state === 'go' ? 'animate-spin border-primary border-t-transparent' : state === 'bad' ? 'border-bad' : 'border-border')}>
      {state === 'ok' ? <Check className="size-3" /> : null}</span>
    <span className="min-w-0 flex-1">{children}</span>
  </li>;
}

/**
 * 新建想法：只问一句话，名字和发起人由系统补；第二步给一条接入命令，
 * 页面轮询接入进度，依次点亮「申请 → 批准连上 → 第 1 个会话」。命令里不带任何凭据，授权仍是页面上的一次批准。
 */
export function NewIdeaDialog({ open, projects, projectId: initialProject, onClose, onOpenIdea }: {
  open: boolean; projects: IdeaProject[]; projectId: string; onClose: () => void; onOpenIdea: (projectId: string, ideaId: string) => void;
}): JSX.Element {
  const [line, setLine] = useState('');
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(false);
  const [projectId, setProjectId] = useState(initialProject);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Created | null>(null);
  const [status, setStatus] = useState<IdeaConnectStatus | null>(null);
  const [copied, setCopied] = useState(false);
  const [approving, setApproving] = useState(false);
  const request = useRef({ id: '', body: '' });

  useEffect(() => {
    if (!open) return;
    setLine(''); setName(''); setEditing(false); setProjectId(initialProject); setBusy(false); setError('');
    setCreated(null); setStatus(null); setCopied(false); request.current = { id: '', body: '' };
  }, [open, initialProject]);

  useEffect(() => {
    if (!created) return undefined;
    let stop = false;
    const path = `${ideasPath(created.projectId)}/${encodeURIComponent(created.ideaId)}/connect`;
    const tick = async () => {
      try {
        const next = await apiRequest<IdeaConnectStatus>(path, { headers: { 'X-CDS-Poll': 'true' } });
        if (!stop) setStatus(next);
      } catch { /* 轮询失败下一拍再试 */ }
      if (!stop) timer = setTimeout(tick, 2000);
    };
    let timer = setTimeout(tick, 300);
    return () => { stop = true; clearTimeout(timer); };
  }, [created]);

  const finalName = tidy(editing ? name : deriveName(line)) || deriveName(line);
  const next = async () => {
    if (!tidy(line) || !finalName || busy) return;
    const input = { type: 'idea.register' as const, name: finalName };
    const body = JSON.stringify([projectId, input]);
    if (request.current.body !== body) request.current = { id: newRequestId(), body };
    setBusy(true); setError('');
    try {
      const receipt = await sendIdeaCommand(projectId, input, request.current.id);
      setCreated({ projectId, ideaId: receipt.result.id, name: receipt.result.name });
    } catch (cause) {
      setError(ideaError(cause));
      if (/同名/.test(ideaError(cause))) { setEditing(true); setName(finalName); }
    } finally { setBusy(false); }
  };
  const approve = async (id: string) => {
    setApproving(true); setError('');
    try { await apiRequest(`/api/access-requests/${encodeURIComponent(id)}/approve`, { method: 'POST', body: {}, retryTransient: false }); }
    catch (cause) { setError(ideaError(cause)); }
    finally { setApproving(false); }
  };

  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const command = created ? connectCommand(origin, created.projectId, created.ideaId) : '';
  const req = status?.request ?? null;
  const done = Boolean(status && status.sessions > 0);
  const closed = req && (req.status === 'rejected' || req.status === 'expired' || req.status === 'cancelled');
  const copy = async () => {
    try { await navigator.clipboard.writeText(command); } catch { /* 剪贴板不可用时仍可手动选中 */ }
    setCopied(true);
  };
  const finish = () => { if (created) onOpenIdea(created.projectId, created.ideaId); };

  let content: JSX.Element;
  if (!created) {
    content = <>
      <DialogHeader><DialogTitle>新建想法</DialogTitle><Stepper step={1} /><DialogDescription className="sr-only">写一句话就能开始</DialogDescription></DialogHeader>
      <DialogBody>
        <form id="idea-new" className="grid gap-2" onSubmit={event => { event.preventDefault(); void next(); }}>
          <label htmlFor="idea-new-line" className="text-[0.8125rem] font-semibold text-foreground">一句话：给谁用，帮他办成什么</label>
          <textarea id="idea-new-line" autoFocus rows={2} maxLength={200} value={line} placeholder="例如：店员用手机扫货架，自动算出要补多少"
            className="min-h-[4.5rem] w-full resize-y rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={event => setLine(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void next(); } }} />
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[0.8125rem] text-muted-foreground">
            名字
            {editing ? <input aria-label="想法名字" autoFocus className="h-7 w-48 rounded-md border border-input bg-card px-2 text-sm text-foreground" value={name} maxLength={60}
              onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); setEditing(false); } }} />
              : <><b className="font-semibold text-foreground">{finalName || '写完一句话自动起'}</b>
                {finalName ? <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => { setName(finalName); setEditing(true); }}>改</Button> : null}</>}
            <span aria-hidden="true">·</span>发起人 <b className="font-semibold text-foreground">我</b>
            {projects.length > 1 ? <><span aria-hidden="true">·</span>项目
              <select aria-label="选择项目" className="h-7 rounded-md border border-input bg-card px-1.5 text-sm text-foreground" value={projectId} onChange={event => setProjectId(event.target.value)}>
                {projects.map(row => <option key={row.id} value={row.id}>{projectLabel(row)}</option>)}
              </select></> : null}
          </p>
          {error ? <p role="alert" className="rounded-md border border-bad/40 bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p> : null}
        </form>
      </DialogBody>
      <DialogFooter className="items-center">
        <span className="mr-auto text-xs text-muted-foreground max-sm:hidden">设计画板由 CDS 建好，Ctrl+Enter 下一步</span>
        <Button size="lg" type="submit" form="idea-new" disabled={!tidy(line) || !finalName || busy}>{busy ? '正在创建' : '下一步'}</Button>
      </DialogFooter>
    </>;
  } else if (done) {
    content = <>
      <DialogHeader><DialogTitle>连上了</DialogTitle><Stepper step={2} /></DialogHeader>
      <DialogBody>
        <div className="flex items-start gap-3.5">
          <span className="flex size-11 shrink-0 animate-in zoom-in-50 items-center justify-center rounded-full bg-ok text-card duration-300"><Check className="size-6" /></span>
          <div><p className="text-base font-semibold text-foreground">「{created.name}」开始了</p>
            <p className="text-[0.8125rem] text-muted-foreground">Codex 已经在问你第一个问题，回到 Codex 回答就行。之后每次打开 Codex，它都会先来这里同步。</p></div>
        </div>
      </DialogBody>
      <DialogFooter><Button size="lg" onClick={finish}>打开这个想法</Button></DialogFooter>
    </>;
  } else {
    const first: 'ok' | 'go' | 'wait' | 'bad' = req ? (closed ? 'bad' : 'ok') : 'go';
    const second: 'ok' | 'go' | 'wait' | 'bad' = !req || closed ? 'wait' : req.delivered ? 'ok' : 'go';
    const third: 'ok' | 'go' | 'wait' | 'bad' = req?.delivered ? 'go' : 'wait';
    content = <>
      <DialogHeader><DialogTitle>连上你电脑里的 Codex</DialogTitle><Stepper step={2} />
        <DialogDescription>在一个新的空文件夹里打开终端，粘贴运行。命令里没有密码，连上要经过一次批准。</DialogDescription></DialogHeader>
      <DialogBody>
        <div className="flex items-center gap-3 rounded-lg bg-muted px-3.5 py-3">
          <code className="min-w-0 flex-1 break-all font-mono text-xs leading-relaxed text-foreground" data-idea-command="">{command}</code>
          <Button variant={copied ? 'outline' : 'default'} onClick={() => void copy()}>{copied ? <><Check />已复制</> : <><Copy />复制</>}</Button>
        </div>
        <ol className="mt-4 grid gap-2" aria-live="polite">
          <Row state={first}>{closed ? `申请已${req!.status === 'rejected' ? '被拒绝' : req!.status === 'expired' ? '过期' : '取消'}，重新运行上面的命令` : req ? `${req.agentName} 发来接入申请` : '等你在终端运行命令'}</Row>
          <Row state={second}>
            {req?.delivered ? '已连上 CDS' : req?.status === 'approved' ? '已批准，Codex 正在领取' : req && !closed
              ? <span className="flex flex-wrap items-center gap-2">等批准{status?.canApprove
                ? <Button size="sm" disabled={approving} onClick={() => void approve(req.id)}>{approving ? '正在批准' : '批准'}</Button>
                : <span className="text-xs">CDS 管理员会在右下角收到提醒</span>}</span>
              : '批准并连上 CDS'}
          </Row>
          <Row state={third}>第 1 次会话开始</Row>
        </ol>
        {error ? <p role="alert" className="mt-3 rounded-md border border-bad/40 bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p> : null}
        <p className="mt-4 text-xs text-muted-foreground">跑完后在同一个文件夹打开 Codex，输入「继续想法 {created.ideaId}」。它会先问你想做什么，把刚才那句话告诉它：「{tidy(line)}」</p>
      </DialogBody>
      <DialogFooter><Button variant="ghost" onClick={finish}>先去想法页等</Button></DialogFooter>
    </>;
  }
  return <Dialog open={open} onOpenChange={value => { if (!value && !busy) { if (created) finish(); else onClose(); } }}>
    <DialogContent className="max-w-xl">{content}</DialogContent>
  </Dialog>;
}
