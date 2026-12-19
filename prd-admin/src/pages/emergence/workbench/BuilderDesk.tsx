import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowUp, Bot, Check, CircleAlert, ExternalLink, LayoutPanelLeft, Mic, Orbit, RotateCw, Square, UserRound } from 'lucide-react';
import { SegmentPills } from '@/components/design/SegmentPills';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { directPreviewSandbox } from '@/components/web-hosting/previewHtml';
import { designPreviewEventDocument, DESIGN_PREVIEW_EVENT_SANDBOX } from '@/components/web-hosting/siteEditPreview';
import { useSpeechInput } from '@/lib/useSpeechInput';
import { useSession, useWorkbench } from './store';
import { NOTE_LABEL, type Direction } from './model';
import { DirectionFace } from './Stars';
import { useBuilderAgent } from './useBuilderAgent';
import { composeTask, recoverTask, readDelivery, type DeliveryStep, type CanvasView, type Delivery } from './builderDelivery';
import './builderDesk.css';

const names = { idea: '方向', board: '草稿画板', design: '设计稿', preview: '成品预览' };
const actions = { board: '发送', design: '共享并出稿', confirm: '确认定稿', build: '开始开发' };
const steps = { board: '已送出画板任务', design: '已送出选定画框与意见', confirm: '已请求定稿', build: '已送出实施任务' };
const blank = { board: '发送任务后，两版草稿会在这里并排显示。', design: '在草稿画板选一版，再把验收要求交给智能体。', preview: '等你核对设计稿、确认定稿并开始开发，预览将回到这里。' };

function Frame({ title, html }: { title: string; html: string }) {
  const doc = useMemo(() => designPreviewEventDocument(html), [html]);
  return <iframe title={title} sandbox={DESIGN_PREVIEW_EVENT_SANDBOX} srcDoc={doc} referrerPolicy="no-referrer" />;
}

function Preview({ url }: { url: string }) {
  const [open, setOpen] = useState(0);
  const host = new URL(url).host;
  return <section className="emw-b-preview" data-testid="builder-preview">
    <header><span title={url}>{host}</span>
      {!!open && <Button size="sm" variant="ghost" onClick={() => setOpen(n => n + 1)} data-testid="builder-reload"><RotateCw size={15} />刷新预览</Button>}
      <a href={url} target="_blank" rel="noreferrer">独立打开<ExternalLink size={14} /></a>
    </header>
    {open ? <iframe key={open} src={url} referrerPolicy="no-referrer" title="实现预览" sandbox={directPreviewSandbox(url)} /> :
      <div className="emw-b-wait"><LayoutPanelLeft size={32} /><strong>实现版已送回</strong>
        <span>确认来自你的项目再打开。需要登录或不允许嵌入时，可独立打开。</span>
        <Button variant="primary" data-testid="builder-open-preview" onClick={() => setOpen(1)}>打开预览</Button>
      </div>}
  </section>;
}

function Requirements({ direction }: { direction: Direction }) {
  const session = useSession();
  return <div className="emw-b-idea">
    <DirectionFace session={session} direction={direction} size={68} />
    <p>{session.origin?.title || session.title}</p>
    <h2>{direction.title}</h2>
    <section><b>我的原话</b><p>{session.focus || session.title}</p>
      {[...direction.notes, ...direction.inherited].map((n, i) => <div key={i}><b>{NOTE_LABEL[n.kind]}</b><p>{n.text}</p></div>)}
      <details><summary>这次还会带上什么</summary><p>{direction.task || direction.description}</p>
        {direction.audience && <p>给{direction.audience}</p>}
        {direction.unknown && <p>待确认 {direction.unknown}</p>}</details>
    </section>
  </div>;
}

function CheckList({ design }: { design: NonNullable<Delivery['design']> }) {
  return <details open className="emw-b-checks"><summary>原型检查 {design.checks.filter(c => c.status === 'passed').length} / {design.checks.length} 通过</summary>
    {design.checks.map((c, i) => <div key={i} data-passed={c.status === 'passed'}>
      {c.status === 'passed' ? <Check size={16} aria-label="通过" /> : <CircleAlert size={16} />}
      {c.status === 'failed' ? '未通过 · ' : c.status === 'pending' ? '待检查 · ' : ''}{c.rule}</div>)}</details>;
}

type Agent = ReturnType<typeof useBuilderAgent>;
function ToolRequest({ agent }: { agent: Agent }) {
  return <>{agent.approvals.map(a => <section key={a.approvalId} className="emw-b-approval">
    <strong>需要你决定 · {a.toolName}</strong><p>{a.argsSummary}</p><small>{a.risk}</small>
    <div><Button size="sm" disabled={agent.approving} onClick={() => void agent.approve(a.approvalId, 'deny')}>拒绝</Button>
      <Button size="sm" disabled={agent.approving} onClick={() => void agent.approve(a.approvalId, 'allow')}>仅允许这次</Button></div>
  </section>)}</>;
}

function WaitState({ label }: { label: string }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const tick = setInterval(() => setElapsed(x => x + 1), 1000);
    return () => clearInterval(tick);
  }, []);
  return <div role="status" className="emw-b-progress"><MapSpinner size={15} />{label}<span>{elapsed} 秒</span></div>;
}

function TaskDesk({ agent, direction, close }: { agent: Agent; direction: Direction; close: () => void }) {
  const session = useSession();
  const blocked = useWorkbench(s => s.savingNotes > 0 || s.notesOutdated);
  const project = agent.connection?.projectId ?? '';
  const { delivery, turns, pending } = useMemo(() => readDelivery(agent.messages, project), [agent.messages, project]);
  const { board, design, confirmed, previewUrl } = delivery;
  const [focus, setFocus] = useState<{ after?: string; view: CanvasView }>();
  const [picked, setPicked] = useState<{ board: string; revision: number; id: string }>();
  const [consent, setConsent] = useState(false);
  const [review, setReview] = useState(false);
  const [retry, setRetry] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string,string>>({});
  const [warning, setWarning] = useState('');
  const [saying, setSaying] = useState('');
  const last = [...turns].reverse().find(t => t.result);
  const view = focus && focus.after === last?.id ? focus.view : last?.result ?? 'idea';
  const show = (v: CanvasView) => setFocus({ after: last?.id, view: v });
  const chosen = board?.frames.find(f => f.id === (design?.frameId ?? (picked?.board === board.boardId && picked.revision === board.revision ? picked.id : undefined)));
  const good = design?.checks.every(c => c.status === 'passed');
  const revise = !!design && !good;
  const step: DeliveryStep = confirmed ? 'build' : design && !revise ? 'confirm' : board ? 'design' : 'board';
  const draftKey = [step,board?.boardId,board?.revision,chosen?.id,design?.designId,design?.version].join('/');
  const hint = !board ? '先给我两版，让我试试哪版更顺手。'
    : !design ? '请沿用这版，把我前面的要求写成可验证的步骤。'
      : revise ? '请在原稿上修订未通过的项目，再逐项检查，先不定稿。'
      : !confirmed ? '把这版定为实施基线。' : '按这版实现，逐项验证，给我一个能打开的预览。';
  const text = drafts[draftKey] ?? '';
  const change = (value: string) => setDrafts(old => ({ ...old, [draftKey]: value }));
  const waiting = agent.loading || agent.busy;
  const unresolved = pending && pending.requestId !== retry && !waiting;
  const lock = waiting || !!agent.error || !agent.connection || !!blocked || !!previewUrl;
  const speech = useSpeechInput({
    onResult: (final, partial) => change((saying + final + partial).slice(0, 1200)),
    onError: setWarning,
  });
  const log = useRef<HTMLDivElement>(null);
  const lastWords = turns.at(-1)?.content;
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [turns.length, lastWords, agent.phase, agent.approvals.length]);
  const choose = (id: string) => {
    if (!board || design || waiting) return;
    speech.cancel();
    setPicked({ id, board: board.boardId, revision: board.revision });
    setConsent(false);
    input.current?.focus({ preventScroll: true });
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const canSubmit = !lock && !unresolved && (step !== 'design' || (chosen && (revise || consent))) && (step !== 'confirm' || good);
  const send = async () => {
    if (!canSubmit || speech.listening) return;
    if (step === 'confirm' && !review) { setReview(true); return; }
    const preface = revise ? design.designId + ' · V' + design.version + ' '
      : step === 'design' ? board?.boardId + ' 选「' + chosen?.title + '」，同意共享整张画板并出稿。'
      : step === 'confirm' || step === 'build' ? design?.designId + ' · V' + design?.version + ' ' : '';
    const words = preface + (text.trim() || hint);
    setWarning('');
    try {
      const accepted = await agent.send(composeTask(step, words, project, session, direction, delivery, chosen?.id));
      if (accepted) { setReview(false); setConsent(false); setRetry(undefined); }
    } catch { setWarning('请先刷新会话，核对当前画框和版本再发送。'); }
  };
  const onMic = () => {
    setWarning('');
    if (!speech.listening) setSaying(text);
    try { speech.toggle(); } catch { setWarning('暂时无法使用麦克风，可以直接输入。'); }
  };
  const frameNames = ['A', 'B'];
  const preview = !!previewUrl && view === 'preview';
  return <section className="emw-builder" aria-label="涌现开发工作区" data-testid="builder-desk">
    <header>
      <Button variant="ghost" size="sm" onClick={close} data-testid="builder-close"><ArrowLeft size={16} />方向图</Button>
      <strong title={session.title}>{session.origin?.title || session.title}</strong>
      <SegmentPills<CanvasView> value={view} options={(Object.keys(names) as CanvasView[]).map(value => ({ value, label: names[value] }))}
        onChange={show} ariaLabel="本方向的成果" />
    </header>
    <div className="emw-b-content">
      <div className="emw-b-stage">
        {view === 'idea' && <Requirements direction={direction} />}
        {board && <div hidden={view !== 'board'} className="emw-b-sheet">
          <h3><span>CDS 自由画板</span><small>{board.boardId} · R{board.revision}</small></h3>
          <div className="emw-b-pair">{board.frames.map((f, i) =>
            <section key={f.id} data-chosen={f === chosen}>
              <header><b>{frameNames[i]}</b><span title={f.title}>{f.title}</span>
                <Button size="sm" disabled={!!design || waiting} aria-pressed={f === chosen} onClick={() => choose(f.id)} data-testid={'builder-pick-' + i}>{f === chosen ? <><Check size={14} />已选</> : '选这版'}</Button>
              </header>
              <Frame title={frameNames[i] + ' · ' + f.title} html={f.html} />
            </section>)}</div>
        </div>}
        {design && <div hidden={view !== 'design'} className="emw-b-sheet">
          <h3><span>CDS 设计稿 V{design.version}</span><small>{design.designId} {chosen?.title}</small>
            <b>{confirmed ? '实施基线' : '待定稿'}</b></h3>
          <Frame title={'设计稿 V' + design.version} html={design.html} />
        </div>}
        {previewUrl && <div hidden={!preview} className="emw-b-sheet">
          <h3><span>成品预览 V{design?.version}</span><small>源自 {design?.designId}</small></h3>
          <Preview key={previewUrl} url={previewUrl} />
        </div>}
        {view !== 'idea' && (view === 'board' ? !board : view === 'design' ? !design : !previewUrl) &&
          <div className="emw-b-wait"><Orbit size={32} /><strong>{names[view]}</strong><p>{blank[view]}</p>
            <Button size="sm" onClick={() => show(last?.result ?? 'idea')}>回到{names[last?.result ?? 'idea']}</Button></div>}
      </div>
      <aside className="emw-b-thread">
        <header><Bot size={23} /><div><strong>开发智能体</strong>
          {agent.connections.length > 1 && !agent.sessionId ?
            <select aria-label="选择 CDS 项目" value={agent.connection?.id ?? ''} disabled={waiting} onChange={e => agent.selectConnection(e.target.value)}>
              <option value="" disabled>选择项目</option>
              {agent.connections.map(c => <option key={c.id} value={c.id}>{c.partnerName} · {c.projectId}</option>)}
            </select> : <small>{agent.connection ? agent.connection.partnerName + ' · ' + project : 'CDS 项目'}</small>}</div>
          <Button variant="ghost" size="sm" disabled={agent.loading || agent.approving} aria-label="重新读取会话" onClick={agent.refresh}><RotateCw size={16} /></Button>
        </header>
        <div role="log" ref={log} className="emw-b-turns" aria-label="开发对话">
          <section className="emw-b-source">
            <strong>来自涌现 · {direction.title}</strong>
            <p>{session.focus || session.title}</p>
            {[...direction.notes, ...direction.inherited].map((n,i) => <p key={i}>{n.text}</p>)}
          </section>
          {!turns.length && !agent.error && !agent.loading && <p className="emw-b-tip">发送后，开发智能体会在当前项目的个人画板做两版。你可以在这里直接试。</p>}
          {turns.map(t => <article key={t.id} data-who={t.role}>
            <strong>{t.role === 'user' ? <><UserRound size={14} />我</> : <><Bot size={15} />开发智能体</>}</strong>
            <p>{t.content}</p>
            {t.step && <small>{t.recovering ? '只读查询上次结果' : steps[t.step]}</small>}
            {t.result && <Button size="sm" variant="secondary" onClick={() => show(t.result!)}><LayoutPanelLeft size={14} />{names[t.result]}</Button>}
            {t.link && !t.result && <a href={t.link} target="_blank" rel="noreferrer">打开原链接 · {new URL(t.link).host}</a>}
            {!waiting && t.warning && <p role="alert">{t.warning}</p>}
          </article>)}
          {design && !confirmed && <CheckList design={design} />}
          {!!agent.approvals.length && <ToolRequest agent={agent} />}
          {waiting && <WaitState label={agent.phase || '正在读取会话'} />}
        </div>
        <div className="emw-b-composer">
          {(agent.error || warning || blocked) && <div role="alert">{agent.error || warning || '请先回方向图核对刚保存的要求。'}</div>}
          {unresolved ? <div className="emw-b-approval">
              <strong>这次还没有收到完整成果</strong>
              <p>先读取已有结果，避免重复执行。确认任务没有执行时，可以重新发起。</p>
              <div><Button size="sm" disabled={lock} onClick={() => { setRetry(pending.requestId); setReview(false); }}>重新编辑</Button>
              <Button size="sm" variant="primary" disabled={lock} onClick={() => void agent.send(recoverTask(pending, '请核对并补回上次的结果。'))}>只读补回结果</Button></div>
            </div>
            : previewUrl ? <p className="emw-b-tip">按设计稿的要求试一次。此处仅供预览，正式签收以 CDS 验收为准。</p>
            : step === 'design' && !chosen ? <Button onClick={() => show('board')} disabled={waiting}>在草稿画板选一版</Button>
            : review ? <div className="emw-b-approval">
              <strong>将 {design?.designId} 的 V{design?.version} 定为实施基线？</strong>
              <p>后续开发将与这一版对照。需要 CDS 定稿权限。</p>
              <div><Button size="sm" disabled={waiting} onClick={() => setReview(false)}>取消</Button>
              <Button size="sm" variant="primary" disabled={!canSubmit} onClick={() => void send()} data-testid="builder-confirm">确认 V{design?.version}</Button></div>
            </div> : <>
              {step === 'design' && !revise && <label className="emw-b-consent"><input type="checkbox" disabled={waiting} checked={consent} data-testid="builder-share" onChange={e => setConsent(e.target.checked)} />同意将整张画板共享给团队，只用所选方案出稿</label>}
              <div className="emw-b-input">
                <textarea ref={input} aria-label="告诉开发智能体" maxLength={1200} value={text} rows={2} placeholder={hint} data-testid="builder-words"
                  disabled={lock} readOnly={speech.listening} onChange={e => change(e.target.value)} />
                <div>
                  {speech.supported && <Button size="sm" aria-label={speech.listening ? '停止听写' : '语音输入'} aria-pressed={speech.listening} variant="ghost" disabled={lock} onClick={onMic}>
                    {speech.listening ? <><Square size={13} />停止听写</> : <Mic size={17} />}</Button>}
                  <small>{chosen && !design ? chosen.title : confirmed ? '实施基线 V' + design?.version : board ? 'V' + design?.version : '带上原话和要求'}</small>
                  <Button variant="primary" size="sm" disabled={!canSubmit || speech.listening} data-testid="builder-send" onClick={() => void send()}>
                    {revise ? '请修订并复查' : actions[step]}<ArrowUp size={16} /></Button>
                </div>
              </div>
            </>}
        </div>
      </aside>
    </div>
  </section>;
}

export function BuilderDesk({ direction, close }: { direction: Direction; close: () => void }) {
  const tree = useWorkbench(s => s.session.id);
  const agent = useBuilderAgent(JSON.stringify([tree, direction.id]));
  return <TaskDesk key={agent.connection?.id ?? 'loading'} agent={agent} direction={direction} close={close} />;
}
