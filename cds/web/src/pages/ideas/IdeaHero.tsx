import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Check, DoorOpen, ExternalLink, Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  ideaGateLabels, ideaGateOfPhase, ideaPhaseLabels, ideaNextPhase,
  type IdeaClosingChoice, type IdeaDetail, type IdeaGate, type IdeaGateRecord,
} from '../../../../src/shared/idea-flow';
import type { IdeaAction } from './IdeaActionDialog';
import { directiveAction, recommendedDirective } from './idea-actions';
import { ideaBlocker, isGovernorOf, isSponsorOf, tidy, type IdeaInput, type IdeaViewer } from './ideas-ui';

export type IdeaRun = {
  /** 立即发出；成功返回 true，失败时错误显示在卡片里。 */
  send: (input: IdeaInput, done: string) => Promise<boolean>;
  /** 5 秒内可撤销，到时再发。 */
  later: (input: IdeaInput, done: string) => void;
  open: (action: IdeaAction) => void;
  error: string;
};

type Tone = 'mine' | 'calm' | 'ok' | 'warn';
const toneClass: Record<Tone, string> = {
  mine: 'border-primary/45 bg-card shadow-[0_0_0_0.1875rem_hsl(var(--primary)/0.08)]',
  calm: 'border-border bg-muted/50',
  ok: 'border-ok/45 bg-ok-soft',
  warn: 'border-warn/45 bg-warn-soft',
};

function Card({ tone, kicker, title, children, desc }: { tone: Tone; kicker: string; title: ReactNode; desc?: ReactNode; children?: ReactNode }): JSX.Element {
  return <section aria-label="现在要做的事" data-idea-hero={tone} className={cn('mt-5 rounded-2xl border p-5 md:px-6', toneClass[tone])}>
    <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
      {tone === 'mine' || tone === 'warn' ? <span className="size-[0.4375rem] rounded-full bg-primary shadow-[0_0_0_0.1875rem_hsl(var(--primary)/0.2)]" aria-hidden="true" /> : null}
      {kicker}
    </p>
    <h2 className="mt-1 text-lg font-semibold text-foreground">{title}</h2>
    {desc ? <div className="mt-0.5 text-[0.8125rem] text-muted-foreground">{desc}</div> : null}
    {children}
  </section>;
}

function Actions({ children, note }: { children: ReactNode; note?: ReactNode }): JSX.Element {
  return <div className="mt-4 flex flex-wrap items-center gap-2.5 [&>button]:max-md:flex-1">{children}{note ? <span className="text-xs text-muted-foreground">{note}</span> : null}</div>;
}

function Chips({ items, onPick }: { items: string[]; onPick: (value: string) => void }): JSX.Element {
  return <div className="flex flex-wrap gap-1.5">{items.map(item => <button key={item} type="button" onClick={() => onPick(item)}
    className="rounded-full border border-dashed border-border px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/60 hover:text-primary">{item}</button>)}</div>;
}

const inputClass = 'w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const ErrorLine = ({ text }: { text: string }) => text ? <p role="alert" className="mt-3 rounded-md border border-bad/40 bg-bad-soft px-3 py-2 text-sm text-bad">{text}</p> : null;

/** 最近一次放行的门：过门后的第一屏用它庆祝。 */
export function lastPassedGate(detail: IdeaDetail): IdeaGateRecord | undefined {
  return [...detail.idea.gates].reverse().find(row => row.status === 'passed' && row.review);
}
const celebrateKey = (ideaId: string, at: string) => `cds-idea-celebrated:${ideaId}:${at}`;

function boardHref(projectId: string, boardId: string, frame?: string): string {
  return `/design?${new URLSearchParams({ project: projectId, board: boardId, ...(frame ? { frame } : {}) }).toString()}`;
}

function Celebrate({ detail, gate, onDone }: { detail: IdeaDetail; gate: IdeaGateRecord; onDone: () => void }): JSX.Element {
  const { idea } = detail;
  const review = gate.review!;
  const started = [...idea.gates].reverse().find(row => row.status === 'passed' && row.review && row.review.at < review.at)?.review?.at ?? idea.createdAt;
  const days = Math.max(1, Math.ceil((Date.parse(review.at) - Date.parse(started)) / 86_400_000));
  const stats: Array<[string, string]> = [
    [gate.check ? `${gate.check.passed}/${gate.check.total}` : '通过', '机器检查'],
    [`${days} 天`, `${ideaPhaseLabels[gate.gate]}用时`],
    gate.gate === 'start' && idea.direction ? [`方向 ${idea.direction.code}`, idea.direction.title] : review.estimate ? [review.estimate, '开发估算'] : ['一次通过', `${ideaGateLabels[gate.gate]}`],
  ];
  const next = idea.phase === 'iterate' ? `Codex 下次开工${idea.direction ? `按方向 ${idea.direction.code} ` : ''}做第一页原型，预算 ${idea.budget.iterateRounds + idea.bonus.rounds} 轮`
    : idea.phase === 'launch' ? '研发按上线门清单验收' : '';
  return <section aria-label="过门了" data-idea-hero="celebrate" className="mt-5 rounded-2xl border border-ok/45 bg-ok-soft p-5 md:px-6">
    <div className="flex items-start gap-3.5">
      <span className="flex size-11 shrink-0 animate-in zoom-in-50 items-center justify-center rounded-full bg-ok text-card duration-300"><Check className="size-6" /></span>
      <div className="min-w-0 flex-1">
        <h2 className="text-lg font-semibold text-foreground">{ideaGateLabels[gate.gate]}通过，进入{ideaPhaseLabels[ideaNextPhase[gate.gate]]}</h2>
        <p className="text-[0.8125rem] text-muted-foreground">{review.by.label}的意见：「{review.note}」</p>
      </div>
    </div>
    <div className="mt-4 grid grid-cols-3 gap-2 md:gap-3">
      {stats.map(([value, label]) => <div key={label} className="rounded-lg border border-border bg-card px-3 py-2">
        <div className="truncate text-base font-semibold text-foreground">{value}</div>
        <div className="truncate text-xs text-muted-foreground">{label}</div>
      </div>)}
    </div>
    <div className="mt-4 flex flex-wrap items-center gap-3">
      {next ? <span className="flex-1 text-xs text-muted-foreground">接下来：{next}</span> : <span className="flex-1" />}
      <Button onClick={onDone}>好的</Button>
    </div>
  </section>;
}

function PickCard({ detail, viewer, run }: { detail: IdeaDetail; viewer: IdeaViewer; run: IdeaRun }): JSX.Element {
  const { idea, summary, board } = detail;
  const can = isSponsorOf(summary, viewer);
  const [picked, setPicked] = useState('');
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const frames = board?.frames ?? [];
  const frame = frames.find(row => row.code === picked);
  const sponsor = summary.sponsor?.label || '发起人';
  const submit = async () => {
    const note = tidy(why);
    if (!frame || busy) return;
    if (!note) { input.current?.focus(); return; }
    setBusy(true);
    const ok = await run.send({ type: 'idea.pick', ideaId: idea.id, code: frame.code, note }, `已选 ${frame.code}，Codex 去补齐一页纸`);
    setBusy(false);
    if (ok) { setPicked(''); setWhy(''); }
  };
  const governor = isGovernorOf(summary, viewer);
  return <Card tone={can ? 'mine' : 'calm'} kicker={can ? '轮到你' : '等别人'} title={can ? '选一个方向' : `等${sponsor}选方向`}
    desc={can ? `Codex 画了 ${frames.length} 个方向。点你要的那张，再说一句为什么，研发接手时会看这句。` : `${sponsor}选完，Codex 才会补齐一页纸并申请立项门。`}>
    <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {frames.map(row => {
        const on = picked === row.code;
        return <div key={row.id} className={cn('flex flex-col overflow-hidden rounded-xl border bg-card transition-[border-color,box-shadow,opacity]',
          on ? 'border-primary shadow-[0_0_0_0.1875rem_hsl(var(--primary)/0.18)]' : 'border-border', picked && !on ? 'opacity-55' : null)}>
          <button type="button" disabled={!can} aria-pressed={on} onClick={() => { if (picked !== row.code) setWhy(''); setPicked(row.code); setTimeout(() => input.current?.focus(), 0); }}
            className="flex flex-1 flex-col text-left enabled:hover:bg-muted/40 disabled:cursor-default">
            <span className="flex h-24 items-center justify-center bg-muted text-3xl font-semibold text-muted-foreground/70" aria-hidden="true">{row.code}</span>
            <span className="flex items-center gap-2 px-3 py-2.5 text-[0.8125rem]">
              <span className="min-w-0 flex-1 truncate text-foreground">{row.title}</span>
              <span className={cn('flex size-[1.125rem] shrink-0 items-center justify-center rounded-full border', on ? 'border-primary bg-primary text-primary-foreground' : 'border-border')}>
                {on ? <Check className="size-3" /> : null}</span>
            </span>
          </button>
          {idea.board ? <Link to={boardHref(idea.projectId, idea.board.id, row.code)} className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground">
            <ExternalLink className="mr-1 inline size-3" />在画板里看大图</Link> : null}
        </div>;
      })}
    </div>
    {can && frame ? <>
      <div className="mt-4 grid gap-2">
        <label htmlFor="idea-pick-why" className="text-[0.8125rem] font-semibold text-foreground">为什么选 {frame.code}？</label>
        <Chips items={['最贴近现在的用法', '最快能做出来', '最常做的事最顺手']} onPick={setWhy} />
        <input id="idea-pick-why" ref={input} className={inputClass} placeholder="一句话就够，回车提交" value={why} maxLength={300}
          onChange={event => setWhy(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); } }} />
      </div>
      <Actions note="立项门审查前都可以重选。">
        <Button size="lg" disabled={busy || !tidy(why)} onClick={() => void submit()}>{busy ? '正在保存' : `就选 ${frame.code}`}</Button>
      </Actions>
    </> : null}
    {!can && governor ? <Actions><Button variant="outline" onClick={() => run.open(directiveAction(idea.id, recommendedDirective(summary)))}><Send />提醒{sponsor}</Button></Actions> : null}
    <ErrorLine text={run.error} />
  </Card>;
}

const closingSub = (choice: IdeaClosingChoice, detail: IdeaDetail): string => {
  const gaps = detail.summary.missing.length;
  if (choice === 'A') return gaps ? `差的 ${gaps} 项交给审查时判断` : '机器检查都过了';
  if (choice === 'B') return detail.idea.phase === 'iterate' ? '只做最要紧的一件，再给 3 轮' : '收窄范围，再多 1 次会话和 1 天';
  return '暂停这个想法，流程负责人可以恢复';
};
const closingTitle: Record<IdeaClosingChoice, string> = { A: '就按现在的申请过门', B: '缩小范围再做', C: '先停下' };

/** 收口是整个流程里最难受的一刻：语气放平，替发起人算好推荐项，选完 5 秒内可撤销。 */
function ClosingCard({ detail, viewer, run }: { detail: IdeaDetail; viewer: IdeaViewer; run: IdeaRun }): JSX.Element {
  const { idea, summary } = detail;
  const can = isSponsorOf(summary, viewer);
  const [chosen, setChosen] = useState<IdeaClosingChoice | null>(null);
  const advice = summary.advice;
  const last = idea.rounds.at(-1);
  const sponsor = summary.sponsor?.label || '发起人';
  const title = summary.budget?.exhausted
    ? `${ideaPhaseLabels[idea.phase]}预算用完了${summary.score ? `，现在 ${summary.score.passed}/${summary.score.total}` : ''}`
    : `这几轮分数没再涨${last ? `，停在 ${last.passed}/${last.total}` : ''}`;
  const choose = (choice: IdeaClosingChoice) => {
    setChosen(choice);
    const note = `${closingTitle[choice]}：${closingSub(choice, detail)}`;
    run.later({ type: 'idea.decide', ideaId: idea.id, choice, note }, choice === 'C' ? '已暂停，流程负责人可以恢复' : 'Codex 下次开工按这个做');
  };
  return <Card tone={can ? 'warn' : 'calm'} kicker={can ? '轮到你' : '等别人'} title={title}
    desc={can ? '选一个，Codex 下次开工照做。' : `等${sponsor}选怎么收，选完 Codex 下次开工照做。`}>
    <div className="mt-5 grid gap-3.5 md:grid-cols-3 md:gap-2.5">
      {(['A', 'B', 'C'] as const).map(choice => {
        const rec = advice?.choice === choice;
        return <button key={choice} type="button" disabled={!can || Boolean(chosen)} onClick={() => choose(choice)} aria-pressed={chosen === choice}
          className={cn('relative rounded-xl border bg-card px-4 py-3.5 text-left transition-colors enabled:hover:border-primary/50 disabled:cursor-default',
            rec ? 'border-primary shadow-[0_0_0_0.1875rem_hsl(var(--primary)/0.14)]' : 'border-border',
            chosen && chosen !== choice ? 'opacity-50' : null, !can ? 'opacity-75' : null)}>
          {rec ? <span className="absolute -top-2.5 right-3 rounded-full bg-primary px-2 text-[0.6875rem] font-semibold text-primary-foreground">推荐</span> : null}
          <b className="block text-sm font-semibold text-foreground">{closingTitle[choice]}</b>
          <span className="text-xs text-muted-foreground">{closingSub(choice, detail)}</span>
        </button>;
      })}
    </div>
    {advice ? <p className="mt-3 text-xs text-muted-foreground"><b className="font-semibold text-foreground">为什么推荐 {advice.choice}：</b>{advice.reason}。</p> : null}
    <ErrorLine text={run.error} />
  </Card>;
}

/** 申请过门：服务器复查期间按检查项逐条点亮，不让界面干等。 */
function ApplyCard({ detail, viewer, run, gate }: { detail: IdeaDetail; viewer: IdeaViewer; run: IdeaRun; gate: IdeaGate }): JSX.Element {
  const { idea, summary } = detail;
  const can = isSponsorOf(summary, viewer);
  const [checking, setChecking] = useState(false);
  const [lit, setLit] = useState(0);
  const items = idea.lastReport?.phase === idea.phase ? idea.lastReport.items : [];
  useEffect(() => {
    if (!checking) return undefined;
    const timer = setInterval(() => setLit(n => Math.min(items.length - 1, n + 1)), 160);
    return () => clearInterval(timer);
  }, [checking, items.length]);
  const name = ideaGateLabels[gate];
  const apply = async () => {
    setChecking(true); setLit(0);
    await run.send({ type: 'gate.request', ideaId: idea.id, gate }, gate === 'launch' ? `已申请${name}` : `CDS 复查通过，${name}已申请`);
    setChecking(false);
  };
  if (checking && gate !== 'launch') {
    return <Card tone="mine" kicker={name} title={`CDS 正在服务器上复查${idea.lastReport?.commit ? `提交 ${idea.lastReport.commit.slice(0, 7)}` : ''}`}>
      <ol className="mt-3.5 grid gap-1.5">{items.map((item, index) => <li key={item.id} className={cn('flex items-center gap-2 text-[0.8125rem]', index < lit ? 'text-foreground' : 'text-muted-foreground')}>
        <span className={cn('flex size-[1.125rem] shrink-0 items-center justify-center rounded-full border-[0.09375rem]',
          index < lit ? 'border-ok bg-ok text-card' : index === lit ? 'animate-spin border-primary border-t-transparent' : 'border-border')}>
          {index < lit ? <Check className="size-3" /> : null}</span>{item.title}</li>)}</ol>
    </Card>;
  }
  const sponsor = summary.sponsor?.label || '发起人';
  const head = gate === 'launch' ? '研发验收完了吗' : `${name}的机器检查全过了`;
  return can
    ? <Card tone="mine" kicker="轮到你" title={head} desc={gate === 'launch' ? '申请后由研发按上线门清单验收，通过就上线。' : '申请后 CDS 会对同一个提交再查一遍，几秒钟。'}>
      <Actions><Button size="lg" disabled={checking} onClick={() => void apply()}><DoorOpen />{checking ? '正在申请' : `申请${name}`}</Button></Actions>
      <ErrorLine text={run.error} />
    </Card>
    : <Card tone="calm" kicker="等别人" title={`等${sponsor}申请${name}`} />;
}

function ConfirmCard({ detail, viewer, run, open }: { detail: IdeaDetail; viewer: IdeaViewer; run: IdeaRun; open: IdeaGateRecord }): JSX.Element {
  const { idea, summary } = detail;
  const [busy, setBusy] = useState(false);
  const reviewer = open.gate === 'iterate' ? '研发' : '流程负责人';
  const name = ideaGateLabels[open.gate];
  const sponsor = summary.sponsor?.label || '发起人';
  if (!isSponsorOf(summary, viewer)) {
    return <Card tone="calm" kicker="等别人" title={`等${sponsor}确认${name}`} desc={`CDS 已经复查通过，${sponsor}确认后轮到${reviewer}审查。`}>
      {isGovernorOf(summary, viewer) ? <Actions><Button variant="outline" onClick={() => run.open(directiveAction(idea.id, recommendedDirective(summary)))}><Send />提醒{sponsor}</Button></Actions> : null}
    </Card>;
  }
  return <Card tone="mine" kicker="轮到你" title={`CDS 复查通过，确认后交给${reviewer}审`}
    desc={`确认的意思是：这就是我要的${idea.direction && open.gate === 'start' ? `，方向 ${idea.direction.code}「${idea.direction.note}」` : ''}。`}>
    <Actions><Button size="lg" disabled={busy} onClick={async () => {
      setBusy(true); await run.send({ type: 'gate.confirm', ideaId: idea.id, gate: open.gate }, `已确认，交给${reviewer}审`); setBusy(false);
    }}>{busy ? '正在确认' : `我确认，交给${reviewer}审`}</Button></Actions>
    <ErrorLine text={run.error} />
  </Card>;
}

const reviewChips: Record<IdeaGate, string[]> = {
  start: ['方向清楚，范围够小', '一页纸和方向稿对得上', '先做这一件，值得'],
  iterate: ['原型和页面清单对得上', '业务规则都能判断对错', '可以开工'],
  launch: ['验收清单都过了', '线上数据正常', '可以上线'],
};

function ReviewCard({ detail, viewer, run, open }: { detail: IdeaDetail; viewer: IdeaViewer; run: IdeaRun; open: IdeaGateRecord }): JSX.Element {
  const { idea, summary } = detail;
  const [note, setNote] = useState('');
  const [estimate, setEstimate] = useState('');
  const [busy, setBusy] = useState<'pass' | 'return' | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const name = ideaGateLabels[open.gate];
  const sponsor = summary.sponsor?.label || '发起人';
  const reviewer = open.gate === 'iterate' ? '研发' : '流程负责人';
  if (!isGovernorOf(summary, viewer)) {
    return <Card tone="calm" kicker="等别人" title={`等${reviewer}审查${name}`}
      desc={isSponsorOf(summary, viewer) ? '你已经确认了。发起人不审自己的想法，审完这里会告诉你结果。' : `${sponsor}已确认。`} />;
  }
  const submit = async (verdict: 'pass' | 'return') => {
    const text = tidy(note);
    if (!text) { area.current?.focus(); return; }
    setBusy(verdict);
    const ok = await run.send({ type: 'gate.review', ideaId: idea.id, gate: open.gate, verdict, note: text, ...(tidy(estimate) ? { estimate: tidy(estimate) } : {}) },
      verdict === 'pass' ? `${name}已放行` : '已退回，Codex 下次开工先看你的意见');
    setBusy(null);
    if (ok) setNote('');
  };
  const next = ideaPhaseLabels[ideaNextPhase[open.gate]];
  return <Card tone="mine" kicker="轮到你审" title={`${name}：${sponsor}已确认${open.check ? `，机器检查 ${open.check.passed}/${open.check.total}` : ''}`}
    desc={<>{open.gate === 'start' && idea.direction ? `选的是方向 ${idea.direction.code}，理由「${idea.direction.note}」。` : ''}看范围是不是够小、值不值得进{next}。</>}>
    <div className="mt-4 grid gap-2">
      <Chips items={reviewChips[open.gate]} onPick={value => setNote(current => tidy(current ? `${current}；${value}` : value))} />
      <textarea ref={area} aria-label="审查意见" className={cn(inputClass, 'min-h-[4.5rem] resize-y')} placeholder="写一句审查意见，放行和退回都要写"
        value={note} maxLength={600} onChange={event => setNote(event.target.value)} />
      {open.gate === 'iterate' ? <input aria-label="开发估算" className={inputClass} placeholder="开发估算，例如：两人两周（选填）" value={estimate} maxLength={60} onChange={event => setEstimate(event.target.value)} /> : null}
    </div>
    <Actions>
      <Button size="lg" disabled={Boolean(busy) || !tidy(note)} onClick={() => void submit('pass')}>{busy === 'pass' ? '正在放行' : `放行，进入${next}`}</Button>
      <Button size="lg" variant="outline" disabled={Boolean(busy) || !tidy(note)} onClick={() => void submit('return')}>{busy === 'return' ? '正在退回' : '退回'}</Button>
    </Actions>
    <ErrorLine text={run.error} />
  </Card>;
}

/** 现在要做的事：系统算出唯一的下一步，放在最上面，整页只有这里有实心主按钮。 */
export function IdeaHero({ detail, viewer, run }: { detail: IdeaDetail; viewer: IdeaViewer; run: IdeaRun }): JSX.Element {
  const { idea, summary } = detail;
  const passed = lastPassedGate(detail);
  // 只在刚过门、新的一期还没有进展时庆祝：之后又有门的记录或已经出了第一轮，就不再回头放这一屏。
  const fresh = passed?.review && idea.gates.at(-1) === passed && !idea.rounds.length
    && Date.now() - Date.parse(passed.review.at) < 3 * 86_400_000 ? passed : undefined;
  const [dismissed, setDismissed] = useState(() => {
    if (!fresh?.review || typeof sessionStorage === 'undefined') return true;
    return sessionStorage.getItem(celebrateKey(idea.id, fresh.review.at)) === '1';
  });
  if (fresh?.review && !dismissed && idea.phase !== 'live') {
    return <Celebrate detail={detail} gate={fresh} onDone={() => {
      try { sessionStorage.setItem(celebrateKey(idea.id, fresh.review!.at), '1'); } catch { /* 隐私模式下不记也没关系 */ }
      setDismissed(true);
    }} />;
  }
  const blocker = ideaBlocker(summary, viewer);
  const governor = isGovernorOf(summary, viewer);
  const gate = ideaGateOfPhase[idea.phase];
  switch (blocker.key) {
    case 'resume':
      return <Card tone={governor ? 'mine' : 'calm'} kicker={governor ? '轮到你' : '已暂停'} title="这个想法暂停了"
        desc={`推送不再出预览，也不计轮次。${governor ? `恢复后回到${ideaPhaseLabels[idea.pausedFrom ?? 'start']}接着做。` : '流程负责人可以恢复。'}`}>
        {governor ? <Actions><Button size="lg" onClick={() => void run.send({ type: 'idea.resume', ideaId: idea.id }, '已恢复，Codex 下次开工接着做')}>恢复</Button></Actions> : null}
        <ErrorLine text={run.error} />
      </Card>;
    case 'directive':
      return <Card tone="calm" kicker="Codex 在做" title="Codex 下次开工先执行纠偏"
        desc={<ul className="mt-1 space-y-0.5">{summary.pendingDirectives.map(row => <li key={row.id}>{row.type}：{row.text}</li>)}</ul>} />;
    case 'confirm': return <ConfirmCard detail={detail} viewer={viewer} run={run} open={summary.openGate!} />;
    case 'review': return <ReviewCard detail={detail} viewer={viewer} run={run} open={summary.openGate!} />;
    case 'decide': return <ClosingCard detail={detail} viewer={viewer} run={run} />;
    case 'pick': return <PickCard detail={detail} viewer={viewer} run={run} />;
    case 'apply': return gate ? <ApplyCard detail={detail} viewer={viewer} run={run} gate={gate} /> : <></>;
    default: {
      const returned = idea.gates.at(-1)?.status === 'returned' ? idea.gates.at(-1)?.review : undefined;
      const left = summary.missing.length;
      const gateName = gate ? ideaGateLabels[gate] : '下一道门';
      return <Card tone="calm" kicker="Codex 在做"
        title={left ? `离${gateName}还差 ${left} 项，Codex 下次推送会补` : summary.score ? 'Codex 在做' : 'Codex 在做第一轮'}
        desc={<>
          {left ? `${summary.missing.slice(0, 3).join('；')}${left > 3 ? ` 等 ${left} 项` : ''}。每次推送 CDS 自动重查，不用你盯。` : 'Codex 推送后 CDS 自动检查，结果出现在下面。'}
          {returned ? <span className="mt-1.5 block">上次退回的意见：「{returned.note}」，Codex 已收到。</span> : null}
        </>} />;
    }
  }
}
