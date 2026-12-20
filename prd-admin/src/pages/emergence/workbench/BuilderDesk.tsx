import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowUp, Bot, FileCode2, FileText, PanelsTopLeft, ScanEye, Maximize2, Minimize2, MousePointer2, X, Check, CircleAlert, ExternalLink, LayoutPanelLeft, Mic, Orbit, RotateCw, Square, UserRound } from 'lucide-react';
import { SegmentPills } from '@/components/design/SegmentPills';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { directPreviewSandbox } from '@/components/web-hosting/previewHtml';
import { DESIGN_PREVIEW_EVENT_CSP } from '@/components/web-hosting/siteEditPreview';
import { useSpeechInput } from '@/lib/useSpeechInput';
import { useSession, useWorkbench } from './store';
import { boardTask, pageSources, NOTE_LABEL, type Direction } from './model';
import { BuilderReferences, formatBuilderReferences, type BuilderReference } from './BuilderReferences';
import { readTemplate, type PageTemplate, taskSupplement } from './pageSource';
import { useBuilderAgent } from './useBuilderAgent';
import { composeTask, recoverTask, readDelivery, resultUrl, type DeliveryStep, type CanvasView, type Delivery } from './builderDelivery';
import type { useBuilderJobs } from './useBuilderJobs';
import { TeachingLinks } from './TeachingBridge';
import { LiveEntry } from './LiveEntry';
import './builderDesk.css';
import './pageStudio.css';

const names = { idea: '需求', board: '画板', design: '设计稿', preview: '成品' };
const actions = { board: '出页面', design: '共享并出设计稿', confirm: '确认定稿', build: '按定稿开发' };
const steps = { board: '已提交画板任务', design: '已提交设计要求', confirm: '已请求定稿', build: '已提交开发要求' };
const blank = { board: '发送任务后，两版草稿会在这里并排显示。', design: '在草稿画板选一版，再把验收要求交给智能体。', preview: '等你核对设计稿、确认定稿并开始开发，预览将回到这里。' };

function Frame({ title, html }: { title: string; html: string }) {
  // 让浏览器派发表单校验事件，仍由首个 CSP 禁止联网和表单外发，脚本保持不透明源。
  const doc = useMemo(() => '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
    DESIGN_PREVIEW_EVENT_CSP + '">' + html, [html]);
  return <iframe title={title} sandbox="allow-scripts allow-forms" srcDoc={doc} referrerPolicy="no-referrer" />;
}

const introductions = {
  idea: '只处理当前方向，核对带入的材料',
  board: '试两种做法，选一版',
  design: '看选定方案，逐项验收',
  preview: '用开发好的页面实际操作',
};
const seen = new Set<string>();

function Preview({ url, trusted }: { url: string; trusted: boolean }) {
  const [open, setOpen] = useState(trusted ? 1 : 0);
  const [reveal, setReveal] = useState(() => trusted && !seen.has(url));
  const host = new URL(url).host;
  useEffect(() => {
    if (!reveal) return;
    seen.add(url);
    const timer = setTimeout(() => setReveal(false), 1650);
    return () => clearTimeout(timer);
  }, [reveal, url]);
  return <section className="emw-b-preview" data-testid="builder-preview">
    <header><span title={url}>{host}</span>
      {!!open && <Button size="sm" variant="ghost" onClick={() => setOpen(n => n + 1)} data-testid="builder-reload"><RotateCw size={15} />刷新预览</Button>}
      <a href={url} target="_blank" rel="noreferrer">独立打开<ExternalLink size={14} /></a>
    </header>
    {open ? <div className="emw-page-device">
      <iframe key={open} src={url} referrerPolicy="no-referrer" title="实现预览" sandbox={directPreviewSandbox(url)} />
      {reveal && <div className="emw-page-reveal" role="status" aria-label="正在展开成品">
        <div aria-hidden="true"><i /><i /><i /><i /></div>
        {['布局', '交互', '验收'].map(label => <span key={label}><MousePointer2 size={23} fill="currentColor" /><b>{label}</b></span>)}
      </div>}
    </div> :
      <div className="emw-b-wait"><LayoutPanelLeft size={32} /><strong>项目返回了外部链接</strong>
        <span>请确认链接来自你的项目。</span>
        <Button variant="primary" data-testid="builder-open-preview" onClick={() => setOpen(1)}>打开预览</Button>
      </div>}
  </section>;
}

function Requirements({ direction, template, attach, locked }: {
  direction: Direction; template?: PageTemplate; attach: (file?: File) => void; locked: boolean;
}) {
  const session = useSession();
  const file = useRef<HTMLInputElement>(null);
  const sources = pageSources(session, direction);
  const titles = [...new Set(sources.map(r => r.materialTitle))];
  return <div className="emw-page-brief"><div>
    <small>仅当前方向</small>
    <h2>{direction.title}</h2>
    <p>{session.focus || session.title}</p>
    <ol>{([['board', PanelsTopLeft], ['design', ScanEye], ['preview', MousePointer2]] as const).map(([k, Icon]) =>
      <li key={k}><Icon size={21} /><b>{names[k]}</b><span>{introductions[k]}</span></li>)}</ol>
    <h3>本次依据</h3>
    {!!sources.length && <details><summary><FileText size={17} />{titles.join('、')}<small>{sources.length} 处原文</small></summary>
      {sources.map((r, i) => <p key={i}>第 {r.paragraph} 段 · {r.quote}</p>)}</details>}
    <details><summary>方向要求与补充</summary>
      <p>{direction.task || direction.description}</p>
      {[...direction.notes, ...direction.inherited].map((n, i) => <p key={i}>{NOTE_LABEL[n.kind]} · {n.text}</p>)}
    </details>
    {!locked && <div className="emw-page-template">
      <input type="file" hidden accept=".html,.htm" data-testid="builder-template" ref={file}
        onChange={e => { const first = e.target.files?.[0]; if (first) attach(first); e.target.value = ''; }} />
      {template ? <><FileCode2 size={17} /><span>{template.name}</span>
        <Button size="sm" variant="ghost" aria-label="移除模板" onClick={() => attach()}><X size={14} /></Button></> :
        <><Button size="sm" variant="secondary" onClick={() => file.current?.click()}><FileCode2 size={16} />沿用已有模板</Button>
          <small>可选，发送时附上 HTML 源文件</small></>}
    </div>}
  </div></div>;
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

function WaitState({ label, startedAt }: { label: string; startedAt?: string }) {
  const [elapsed, setElapsed] = useState(() => startedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000)) : 0);
  useEffect(() => {
    const tick = setInterval(() => setElapsed(x => x + 1), 1000);
    return () => clearInterval(tick);
  }, []);
  return <div role="status" className="emw-b-progress"><MapSpinner size={15} />{label}<span>{elapsed} 秒</span></div>;
}

type Jobs = ReturnType<typeof useBuilderJobs>;
type DeskProps = { direction: Direction; close: () => void; initialView?: CanvasView };

function CdsLink({ jobs, kind, id, version }: { jobs?: Jobs; kind: 'board' | 'design'; id: string; version?: number }) {
  const site = resultUrl(jobs?.project?.cdsUrl);
  if (!site || !jobs?.project) return null;
  const href = new URL(site);
  href.pathname = href.pathname.replace(/\/+$/, '') + '/design';
  href.hash = '';
  href.search = new URLSearchParams({ project: jobs.project.projectId, [kind]: id }).toString();
  if (kind === 'design' && version) href.searchParams.set('version', String(version));
  return <a className="inline-flex items-center gap-1 whitespace-nowrap text-sm" href={href.href} target="_blank" rel="noreferrer">在 CDS 查看<ExternalLink size={14} /></a>;
}

function TaskDesk({ legacy, jobs, direction, close, initialView }: DeskProps & ({ jobs: Jobs; legacy?: never } | { jobs?: never; legacy: Agent })) {
  const session = useSession();
  const blocked = useWorkbench(s => s.savingNotes > 0 || s.notesOutdated);
  const agent = legacy ?? jobs;
  const project = jobs?.project?.projectId ?? legacy?.connection?.projectId ?? '';
  const { delivery, turns, pending } = useMemo(() => jobs?.history ?? readDelivery(legacy?.messages ?? [], project), [jobs?.history, legacy?.messages, project]);
  const { board, design, confirmed, previewUrl } = delivery;
  const last = [...turns].reverse().find(t => t.result);
  const [focus, setFocus] = useState<{ after?: string; view: CanvasView } | undefined>(() => initialView ? { after: last?.id, view: initialView } : undefined);
  const [picked, setPicked] = useState<{ board: string; revision: number; id: string }>();
  const [expanded, setExpanded] = useState(false);
  const [consent, setConsent] = useState(false);
  const [review, setReview] = useState(false);
  const [retry, setRetry] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string,string>>({});
  const [warning, setWarning] = useState('');
  const [saying, setSaying] = useState('');
  const view = focus && focus.after === last?.id ? focus.view : last?.result ?? 'idea';
  const show = (v: CanvasView) => setFocus({ after: last?.id, view: v });
  const chosen = board?.frames.find(f => f.id === (design?.frameId ?? (picked?.board === board.boardId && picked.revision === board.revision ? picked.id : undefined)));
  const good = design?.checks.every(c => c.status === 'passed');
  const [refs, setRefs] = useState<BuilderReference[]>([]);
  const [template, setTemplate] = useState<PageTemplate>();
  const [reading, setReading] = useState(false);
  const [editing, setEditing] = useState<'board' | 'design'>();
  const redraw = !!jobs && !!board && !design && editing === 'board';
  const revise = !!design && !confirmed && (!good || editing === 'design');
  const attach = async (file?: File) => {
    setWarning('');
    if (!file) { setTemplate(undefined); return; }
    setReading(true);
    try { setTemplate(await readTemplate(file)); }
    catch { setTemplate(undefined); setWarning('请用 32 KB 以内、不含账号或密钥的完整 HTML 模板。'); }
    finally { setReading(false); }
  };
  const step: DeliveryStep = confirmed ? 'build' : design && !revise ? 'confirm' : board ? 'design' : 'board';
  const draftKey = [redraw ? 'redraw' : revise ? 'revise' : step,board?.boardId,board?.revision,chosen?.id,design?.designId,design?.version].join('/');
  const hint = !board ? '按当前方向做两版。沿用已有规则，给我看两种操作方式。'
    : redraw ? '保留原需求，换两种更简洁的操作方式。'
    : !design ? '用选中的方案出设计稿。把正常操作和例外情况都验一遍。'
    : revise ? good ? '保留功能，简化操作，再跑一次验收。' : '修好未通过的项目，再逐项检查。'
    : !confirmed ? '已核对交互和验收结果，确认这一版。' : '按定稿开发，逐项复验，完成后直接展示成品。';
  const text = drafts[draftKey] ?? hint;
  const change = (value: string) => setDrafts(old => ({ ...old, [draftKey]: value }));
  const waiting = agent.loading || agent.busy;
  const unresolved = pending && pending.requestId !== retry && !waiting;
  const lock = waiting || reading || !!agent.error || !project || !!blocked || !!previewUrl;
  const speech = useSpeechInput({
    onResult: (final, partial) => change((saying + final + partial).slice(0, 1200)),
    onError: setWarning,
  });
  const log = useRef<HTMLDivElement>(null);
  const lastWords = turns.at(-1)?.content;
  useEffect(() => { if (log.current) log.current.scrollTop = turns.length ? log.current.scrollHeight : 0; }, [turns.length, lastWords, agent.phase, legacy?.approvals.length]);
  const choose = (id: string) => {
    if (!board || design || waiting) return;
    speech.cancel();
    setEditing(undefined);
    setExpanded(false);
    setPicked({ id, board: board.boardId, revision: board.revision });
    setConsent(false);
    input.current?.focus({ preventScroll: true });
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const canSubmit = !lock && !unresolved && (step !== 'design' || redraw || (chosen && (revise || consent))) && (step !== 'confirm' || good);
  const send = async () => {
    if (!canSubmit || speech.listening) return;
    if (step === 'confirm' && !review) { setReview(true); return; }
    const preface = revise ? design.designId + ' · V' + design.version + ' '
      : step === 'design' ? board?.boardId + ' 选「' + chosen?.title + '」，同意共享整张画板并出稿。'
      : step === 'confirm' || step === 'build' ? design?.designId + ' · V' + design?.version + ' ' : '';
    const files = [!board && template?.name, ...refs.map(r => r.title)].filter(Boolean);
    const request = (text.trim() || hint) + (files.length ? '\n参考资料 · ' + files.join('、').slice(0, 420) : '');
    const words = preface + request;
    const context = taskSupplement(!board ? template : undefined, formatBuilderReferences(refs));
    const brief = (step === 'board' ? boardTask(session, direction) : '') + context;
    if (brief.length > 64000) { setWarning('本次材料太长，请缩短模板或减少参考资料再发送。'); return; }
    setWarning('');
    try {
      const accepted = jobs ? await jobs.submit({
        step: redraw ? 'redraw' : revise ? 'revise' : step, words: request, brief,
        frameId: redraw ? '' : chosen?.id ?? '', shareConsent: step === 'design' && !revise && !redraw && consent, confirmed: step === 'confirm' && review,
      }) : await legacy.send(composeTask(step, words, project, session, direction, delivery, chosen?.id, context));
      if (accepted) { setRefs([]); setTemplate(undefined); setEditing(undefined); setReview(false); setConsent(false); setRetry(undefined); }
    } catch { setWarning('请先刷新会话，核对当前画框和版本再发送。'); }
  };
  const onMic = () => {
    setWarning('');
    if (!speech.listening) setSaying(text === hint ? '' : text);
    try { speech.toggle(); } catch { setWarning('暂时无法使用麦克风，可以直接输入。'); }
  };
  const considerNavigation = /跳转|引导到|停留|跳到/.test(direction.unknown);
  const frameNames = ['A', 'B'];
  const preview = !!previewUrl && view === 'preview';
  return <section className="emw-builder" aria-label="涌现开发工作区" data-testid="builder-desk" data-page-studio="" data-expanded={expanded || undefined} data-view={view}>
    <header>
      <Button variant="ghost" size="sm" onClick={close} data-testid="builder-close"><ArrowLeft size={16} />方向图</Button>
      <strong title={direction.title}>当前方向 · {direction.title}</strong>
      <SegmentPills<CanvasView> value={view} options={(Object.keys(names) as CanvasView[]).map(value => ({ value, label: names[value], title: introductions[value] }))}
        onChange={show} ariaLabel="本方向的成果" />
      <Button size="sm" variant="ghost" className="emw-page-expand" data-testid="builder-expand"
        aria-label={expanded ? '返回开发对话' : '展开当前内容'} aria-pressed={expanded} onClick={() => setExpanded(x => !x)}>
        {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
      </Button>
    </header>
    <div className="emw-b-content">
      <div className="emw-b-stage">
        {view === 'idea' && <Requirements direction={direction} template={template} attach={file => void attach(file)} locked={!!board || lock} />}
        {board && <div hidden={view !== 'board'} className="emw-b-sheet">
          <h3><span>CDS 自由画板</span><small>{board.boardId} · {design ? '起稿 ' : ''}R{board.revision}</small><CdsLink jobs={jobs} kind="board" id={board.boardId} /></h3>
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
            <CdsLink jobs={jobs} kind="design" id={design.designId} version={design.version} /><b>{confirmed ? '实施基线' : '待定稿'}</b></h3>
          <Frame title={'设计稿 V' + design.version} html={design.html} />
        </div>}
        {previewUrl && <div hidden={!preview} className="emw-b-sheet">
          <h3><span>成品预览 V{design?.version}</span><small>源自 {design?.designId}</small></h3>
          <Preview key={previewUrl} url={previewUrl} trusted={!!jobs && !!delivery.previewHtml} />
        </div>}
        {view !== 'idea' && (view === 'board' ? !board : view === 'design' ? !design : !previewUrl) &&
          <div className="emw-b-wait"><Orbit size={32} /><strong>{names[view]}</strong><p>{blank[view]}</p>
            <Button size="sm" onClick={() => show(last?.result ?? 'idea')}>回到{names[last?.result ?? 'idea']}</Button></div>}
      </div>
      <aside className="emw-b-thread">
        <header><Bot size={23} /><div><strong>开发智能体</strong>
          {legacy && legacy.connections.length > 1 && !legacy.sessionId ?
            <select aria-label="选择 CDS 项目" value={legacy.connection?.id ?? ''} disabled={waiting} onChange={e => legacy.selectConnection(e.target.value)}>
              <option value="" disabled>选择项目</option>
              {legacy.connections.map(c => <option key={c.id} value={c.id}>{c.partnerName} · {c.projectId}</option>)}
            </select> : <small>{jobs?.project?.projectName || (legacy?.connection ? legacy.connection.partnerName + ' · ' + project : 'CDS 项目')}</small>}</div>
          <Button variant="ghost" size="sm" disabled={agent.loading || legacy?.approving} aria-label="重新读取会话" onClick={agent.refresh}><RotateCw size={16} /></Button>
        </header>
        <div role="log" ref={log} className="emw-b-turns" aria-label="开发对话">
          {!turns.length && !agent.error && !agent.loading && <section className="emw-page-question">
            <strong>{direction.unknown ? '涌现时留下的问题' : '这次先看什么？'}</strong>
            <p>{direction.unknown || '当前方向可以先试不同的操作流程，也可以优先比较页面布局。'}</p>
            <div>
              <Button size="sm" variant="secondary" disabled={lock} data-testid="builder-quick-rule"
                onClick={() => change(considerNavigation ? '按材料里的规则做。先让用户看清结果，保留当前页面，不自动跳转。'
                  : '沿用已有要求，优先简化用户操作。没有依据的地方请标明，先不要替我决定。')}>
                {considerNavigation ? '先看结果' : '沿用现有要求'}</Button>
              <Button size="sm" variant="secondary" disabled={lock}
                onClick={() => change('根据当前方向的待确认项做两种不同方案，让我实际点一遍再选。')}>两种都试</Button>
            </div>
          </section>}
          {turns.map(t => <article key={t.id} data-who={t.role}>
            <strong>{t.role === 'user' ? <><UserRound size={14} />我</> : <><Bot size={15} />开发智能体</>}</strong>
            <p>{t.content}</p>
            {t.step && <small>{t.recovering ? '只读查询上次结果' : steps[t.step]}</small>}
            {t.result && <Button size="sm" variant="secondary" onClick={() => show(t.result!)}><LayoutPanelLeft size={14} />{names[t.result]}</Button>}
            {t.link && !t.result && <a href={t.link} target="_blank" rel="noreferrer">打开原链接 · {new URL(t.link).host}</a>}
            {!waiting && t.warning && <p role="alert">{t.warning}</p>}
          </article>)}
          {design && !confirmed && <CheckList design={design} />}
          {legacy && !!legacy.approvals.length && <ToolRequest agent={legacy} />}
          {waiting && <WaitState key={jobs?.startedAt} startedAt={jobs?.startedAt} label={agent.phase || '正在读取会话'} />}
        </div>
        <div className="emw-b-composer">
          {(agent.error || warning || blocked) && <div role="alert">{agent.error || warning || '请先回方向图核对刚保存的要求。'}</div>}
          {unresolved && legacy ? <div className="emw-b-approval">
              <strong>这次还没有收到完整成果</strong>
              <p>先读取已有结果，避免重复执行。确认任务没有执行时，可以重新发起。</p>
              <div><Button size="sm" disabled={lock} onClick={() => { setRetry(pending.requestId); setReview(false); }}>重新编辑</Button>
              <Button size="sm" variant="primary" disabled={lock} onClick={() => void legacy.send(recoverTask(pending, '请核对并补回上次的结果。'))}>只读补回结果</Button></div>
            </div>
            : previewUrl ? <>
              <p className="emw-b-tip">成品已就绪。试完后可以交给自己或同事做教学。</p>
              {jobs && confirmed && design && delivery.previewHtml && <>
                <TeachingLinks nodeId={direction.id} place="preview" title={direction.title} version={design.version} />
                <LiveEntry nodeId={direction.id} place="preview" />
              </>}
            </>
            : step === 'design' && !chosen && !redraw ? <div className="emw-page-actions">
              <span>在画板选一版，再出设计稿</span>
              {view !== 'board' && <Button size="sm" onClick={() => show('board')}>去选方案</Button>}
              {jobs && <Button size="sm" onClick={() => { setEditing('board'); show('board'); }} disabled={waiting}>调整画板</Button>}
            </div>
            : review ? <div className="emw-b-approval">
              <strong>将 {design?.designId} 的 V{design?.version} 定为实施基线？</strong>
              <p>后续开发将与这一版对照。需要 CDS 定稿权限。</p>
              <div><Button size="sm" disabled={waiting} onClick={() => setReview(false)}>取消</Button>
              <Button size="sm" variant="primary" disabled={!canSubmit} onClick={() => void send()} data-testid="builder-confirm">确认 V{design?.version}</Button></div>
            </div> : <>
              {board && !confirmed && <div className="emw-page-actions">
                {!design && jobs && <Button size="sm" variant="ghost" disabled={waiting}
                  onClick={() => { setEditing(redraw ? undefined : 'board'); setConsent(false); show('board'); }}>
                  {redraw ? '返回选版' : '调整画板'}</Button>}
                {design && good && <Button size="sm" variant="ghost" disabled={waiting}
                  onClick={() => { setEditing(revise ? undefined : 'design'); setRefs([]); show('design'); }}>
                  {revise ? '返回定稿' : '修改设计稿'}</Button>}
                <span>{redraw ? '旧版保留在 CDS' : revise ? '修改后会重新验收' : design ? '核对后再定稿' : '仅使用所选方案'}</span>
              </div>}
              {step !== 'confirm' && <BuilderReferences value={refs} onChange={setRefs} disabled={lock} />}
              {step === 'design' && !revise && !redraw && <label className="emw-b-consent"><input type="checkbox" disabled={waiting} checked={consent} data-testid="builder-share" onChange={e => setConsent(e.target.checked)} />同意将整张画板共享给团队，只用所选方案出稿</label>}
              <div className="emw-b-input">
                <textarea ref={input} aria-label="告诉开发智能体" maxLength={1200} value={text} rows={2} placeholder={hint} data-testid="builder-words"
                  disabled={lock} readOnly={speech.listening || step === 'confirm'} onChange={e => change(e.target.value)} />
                <div>
                  {step !== 'confirm' && speech.supported && <Button size="sm" aria-label={speech.listening ? '停止听写' : '语音输入'} aria-pressed={speech.listening} variant="ghost" disabled={lock} onClick={onMic}>
                    {speech.listening ? <><Square size={13} />停止听写</> : <Mic size={17} />}</Button>}
                  <small>{redraw ? '本次改画板' : chosen && !design ? chosen.title : confirmed ? '实施基线 V' + design?.version : board ? 'V' + design?.version : '带上原话和要求'}</small>
                  <Button variant="primary" size="sm" disabled={!canSubmit || speech.listening} data-testid="builder-send" onClick={() => void send()}>
                    {redraw ? '更新画板' : revise ? '修改并复查' : actions[step]}<ArrowUp size={16} /></Button>
                </div>
              </div>
            </>}
        </div>
      </aside>
    </div>
  </section>;
}

function LegacyDesk({ direction, close }: DeskProps) {
  const tree = useWorkbench(s => s.session.id);
  const agent = useBuilderAgent(JSON.stringify([tree, direction.id]));
  return <TaskDesk key={agent.connection?.id ?? 'loading'} legacy={agent} direction={direction} close={close} />;
}

export function BuilderDesk({ jobs, ...props }: DeskProps & { jobs: Jobs }) {
  if (jobs.configured === false) return <LegacyDesk {...props} />;
  if (jobs.project) return <TaskDesk key={jobs.project.projectId} jobs={jobs} {...props} />;
  return <section className="emw-builder" data-testid="builder-desk"><div className="emw-b-wait">
    {jobs.error ? <><p role="alert">{jobs.error}</p><Button onClick={jobs.refresh}>重新读取</Button></> : <WaitState label="正在读取开发任务" />}
    <Button data-testid="builder-close" onClick={props.close}>返回方向图</Button>
  </div></section>;
}
