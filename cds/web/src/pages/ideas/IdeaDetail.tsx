import { Fragment } from 'react';
import { Link } from 'react-router-dom';
import {
  Check, ChevronLeft, CircleAlert, CircleDashed, DoorOpen, ExternalLink, GitBranch, Pause, Play, Send, SlidersHorizontal, Star, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  defaultIdeaBudget, ideaClosingLabels, ideaDirectiveHints, ideaDirectiveTypes, ideaGateLabels, ideaGateOfPhase, ideaPhaseLabels,
  type IdeaBoard, type IdeaBudget, type IdeaCheckItem, type IdeaDetail as IdeaDetailData, type IdeaGate, type IdeaPhase,
} from '../../../../src/shared/idea-flow';
import { budgetText, StatusBadge, Trend } from './IdeaBoard';
import type { IdeaAction } from './IdeaActionDialog';
import { dateLabel } from './ideas-ui';

const track: Array<{ phase: IdeaPhase; gate?: IdeaGate }> = [
  { phase: 'start', gate: 'start' }, { phase: 'iterate', gate: 'iterate' }, { phase: 'launch', gate: 'launch' }, { phase: 'live' },
];
const order: IdeaPhase[] = ['start', 'iterate', 'launch', 'live'];
const budgetLabels: Record<keyof IdeaBudget, string> = {
  startSessions: '开始期会话数', startDays: '开始期天数', stallRounds: '判定停滞的轮数', iterateRounds: '迭代期轮数',
};

function PhaseTrack({ phase, pausedFrom }: { phase: IdeaPhase; pausedFrom?: IdeaPhase }): JSX.Element {
  const current = order.indexOf(phase === 'paused' ? pausedFrom ?? 'start' : phase);
  return <ol className="flex flex-wrap items-center gap-x-2 gap-y-2 text-xs" aria-label="阶段进度">
    {track.map((step, index) => {
      const done = index < current, now = index === current;
      return <Fragment key={step.phase}>
        <li className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1',
          now ? 'border-primary/50 bg-primary/10 text-primary' : done ? 'border-ok/40 text-ok' : 'border-border text-muted-foreground')}
          aria-current={now ? 'step' : undefined}>
          {done ? <Check className="size-3.5" /> : now ? (phase === 'paused' ? <Pause className="size-3.5" /> : <CircleDashed className="size-3.5" />) : null}
          {ideaPhaseLabels[step.phase]}{now && phase === 'paused' ? '（暂停）' : ''}
        </li>
        {step.gate ? <li className={cn('inline-flex items-center gap-1', done ? 'text-ok' : 'text-muted-foreground')} aria-label={ideaGateLabels[step.gate]}>
          <DoorOpen className="size-3.5" />{ideaGateLabels[step.gate]}</li> : null}
      </Fragment>;
    })}
  </ol>;
}

function Panel({ title, children, actions }: { title: string; children: React.ReactNode; actions?: React.ReactNode }): JSX.Element {
  return <section className="space-y-3 rounded-lg border border-border bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold text-foreground">{title}</h2>{actions}</div>
    {children}
  </section>;
}

function boardHref(projectId: string, boardId: string, frame?: string): string {
  const query = new URLSearchParams({ project: projectId, board: boardId, ...(frame ? { frame } : {}) });
  return `/design?${query.toString()}`;
}

/** 设计草稿：想法画板上的方向稿和原型页面。门禁核对的就是这张画板，所以这里只读它，不读本地文件。 */
function DraftsPanel({ detail }: { detail: IdeaDetailData }): JSX.Element {
  const { idea, board } = detail;
  const link = idea.board;
  const pushed = new Map((idea.drafts ?? []).map(row => [row.frameId, row]));
  const hint = idea.phase === 'start'
    ? '开始期至少放两个不同方向，老板选定一个，立项门会核对。'
    : idea.phase === 'iterate' ? '迭代期每个页面推一张原型（npm run board 后 cdscli idea draft --pages），开工门会核对。' : '';
  const open = link && board ? <Button size="sm" variant="outline" asChild>
    <Link to={boardHref(idea.projectId, link.id)}><ExternalLink />在设计画板里打开</Link>
  </Button> : null;
  return <Panel title="设计草稿" actions={open}>
    {!link ? <p className="text-sm text-muted-foreground">这个想法还没有设计草稿画板。让 Codex 运行 cdscli idea link-board 建一张，之后方向稿和原型页面都推到这里。</p>
      : board === null ? <p className="text-sm text-bad">画板 {link.id} 读不到，可能已被删除。让 Codex 运行 cdscli idea link-board 重新建一张。</p>
      : !board ? <p className="text-sm text-muted-foreground">画板 {link.id}</p>
      : <div className="space-y-3">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono">{board.id}</span>
          <span>{board.frames.length} 张草稿</span>
          {idea.direction ? <span>已选定方向 {idea.direction.code}「{idea.direction.title}」</span> : idea.phase === 'start' ? <span>还没选定方向</span> : null}
          {hint ? <span>{hint}</span> : null}
        </p>
        {board.frames.length ? <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {board.frames.map(frame => {
            const record = pushed.get(frame.id);
            const winner = board.winnerFrameId === frame.id;
            return <li key={frame.id}>
              <Link to={boardHref(idea.projectId, board.id, frame.code)}
                className={cn('flex h-full items-start gap-2 rounded-md border p-3 text-sm transition-colors hover:bg-muted',
                  winner ? 'border-primary/50 bg-primary/5' : 'border-border')}>
                {winner ? <Star className="mt-0.5 size-4 shrink-0 text-primary" aria-label="选定的方向" /> : null}
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-foreground">{frame.title}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    <span className="font-mono">{frame.code}</span>
                    {record ? ` · ${ideaPhaseLabels[record.phase]}推送 · ${dateLabel(record.at)}` : ' · 在画板上添加'}
                  </span>
                </span>
              </Link>
            </li>;
          })}
        </ul> : <p className="text-sm text-muted-foreground">画板还是空的。开始期让 Codex 把两三个方向做成单页 HTML，用 cdscli idea draft 推上来。</p>}
      </div>}
  </Panel>;
}

function CheckRow({ item, waived, onWaive }: { item: IdeaCheckItem; waived: boolean; onWaive?: () => void }): JSX.Element {
  const failing = item.status === 'fail' || item.status === 'pending';
  return <li className="flex items-start gap-2 py-2 text-sm">
    {waived ? <Check className="mt-0.5 size-4 shrink-0 text-muted-foreground" /> : failing ? <X className="mt-0.5 size-4 shrink-0 text-bad" /> : <Check className="mt-0.5 size-4 shrink-0 text-ok" />}
    <span className="min-w-0 flex-1">
      <span className="text-foreground">{item.title}</span>
      <span className="ml-2 font-mono text-xs text-muted-foreground">{item.id}</span>
      {waived ? <span className="ml-2 text-xs text-muted-foreground">已豁免</span> : null}
      {failing && item.detail ? <span className="mt-0.5 block break-words text-xs text-muted-foreground">{item.detail}</span> : null}
    </span>
    {failing && !waived && onWaive ? <Button size="sm" variant="ghost" onClick={onWaive}>豁免</Button> : null}
  </li>;
}

export function IdeaDetailView({ detail, viewer, onBack, onAction }: {
  detail: IdeaDetailData; viewer: IdeaBoard['viewer']; onBack: () => void; onAction: (action: IdeaAction) => void;
}): JSX.Element {
  const { idea, summary } = detail;
  const ideaId = idea.id;
  const governor = viewer.canGovern && viewer.kind === 'human' && idea.sponsor?.id !== viewer.id;
  const sponsorView = viewer.kind === 'human' && (!idea.sponsor || idea.sponsor.id === viewer.id);
  const open = summary.openGate;
  const gate = ideaGateOfPhase[idea.phase];
  const report = idea.lastReport;
  const items = [...(report?.items ?? [])].sort((a, b) => Number(b.status === 'fail' || b.status === 'pending') - Number(a.status === 'fail' || a.status === 'pending'));
  const waived = new Set(idea.waivers.filter(row => row.gate === gate).map(row => row.item));
  const activeDirectives = idea.directives.filter(row => row.active);

  const confirm: IdeaAction | null = open && !open.confirmation && sponsorView ? {
    key: 'confirm', title: `确认申请${ideaGateLabels[open.gate]}`, submitLabel: '我确认',
    description: '你是这个想法的发起人。确认表示：现在的内容就是你想要的，可以交给下一位审查。',
    fields: [{ name: 'note', label: '想补充的话', kind: 'textarea' }],
    build: values => ({ type: 'gate.confirm', ideaId, gate: open.gate, ...(values.note.trim() ? { note: values.note.trim() } : {}) }),
  } : null;
  const review: IdeaAction | null = open && governor ? {
    key: 'review', title: `审查${ideaGateLabels[open.gate]}`, submitLabel: '提交审查',
    description: open.confirmation ? 'CDS 已在服务器上对同一个提交复查通过，发起人已确认。' : '发起人还没确认，现在只能退回。',
    fields: [
      { name: 'verdict', label: '结论', kind: 'select', options: open.confirmation
        ? [{ value: 'pass', label: '放行，进入下一期' }, { value: 'return', label: '退回，写清要补什么' }]
        : [{ value: 'return', label: '退回，写清要补什么' }] },
      { name: 'note', label: '审查意见', kind: 'textarea', required: true },
      ...(open.gate === 'iterate' ? [{ name: 'estimate', label: '开发估算', kind: 'text' as const, placeholder: '例如：两人两周', maxLength: 60 }] : []),
    ],
    build: values => ({ type: 'gate.review', ideaId, gate: open.gate, verdict: values.verdict as 'pass' | 'return', note: values.note.trim(),
      ...(values.estimate?.trim() ? { estimate: values.estimate.trim() } : {}) }),
  } : null;
  const waive = (item: IdeaCheckItem): IdeaAction => ({
    key: `waive-${item.id}`, title: `豁免检查项：${item.title}`, submitLabel: '豁免这一项',
    description: '只豁免当前阶段这道门的这一项，记录在历史里。上线门不能豁免。',
    fields: [{ name: 'reason', label: '豁免理由', kind: 'textarea', required: true }],
    build: values => ({ type: 'gate.waive', ideaId, gate: gate as IdeaGate, item: item.id, reason: values.reason.trim() }),
  });
  const directive: IdeaAction = {
    key: 'directive', title: '发纠偏指令', submitLabel: '发出指令',
    description: 'Codex 下次开工会先执行指令，执行完回报。有待执行的指令时不能申请过门。',
    fields: [
      { name: 'type', label: '指令', kind: 'select', options: ideaDirectiveTypes.map(type => ({ value: type, label: type, hint: ideaDirectiveHints[type] })) },
      { name: 'text', label: '要对发起人和 Codex 说的话', kind: 'textarea', required: true },
      { name: 'baseline', label: '冻结基线提交', kind: 'text', placeholder: '只对冻结范围有效，默认最近一次上报的提交', maxLength: 40 },
    ],
    build: values => ({ type: 'directive.issue', ideaId, directiveType: values.type as typeof ideaDirectiveTypes[number], text: values.text.trim(),
      ...(values.type === '冻结范围' && values.baseline.trim() ? { baseline: values.baseline.trim() } : {}) }),
  };
  const budget: IdeaAction = {
    key: 'budget', title: '调整预算', submitLabel: '保存预算',
    description: `默认：开始期 ${defaultIdeaBudget.startSessions} 次会话或 ${defaultIdeaBudget.startDays} 天；迭代期 ${defaultIdeaBudget.iterateRounds} 轮，连续 ${defaultIdeaBudget.stallRounds} 轮不涨分算停滞。`,
    fields: (Object.keys(budgetLabels) as Array<keyof IdeaBudget>).map(key => ({ name: key, label: budgetLabels[key], kind: 'number' as const, initial: String(idea.budget[key]), required: true, maxLength: 3 })),
    build: values => {
      const patch: Partial<IdeaBudget> = {};
      for (const key of Object.keys(budgetLabels) as Array<keyof IdeaBudget>) {
        const next = Number(values[key]);
        if (!Number.isInteger(next) || next < 1 || next > 100) throw new Error(`${budgetLabels[key]}需要 1 到 100 的整数`);
        if (next !== idea.budget[key]) patch[key] = next;
      }
      if (!Object.keys(patch).length) throw new Error('没有改动');
      return { type: 'idea.budget', ideaId, budget: patch };
    },
  };
  const resume: IdeaAction = {
    key: 'resume', title: '恢复这个想法', submitLabel: '恢复',
    description: `回到${ideaPhaseLabels[idea.pausedFrom ?? 'start']}，暂停指令随之失效。`, fields: [],
    build: () => ({ type: 'idea.resume', ideaId }),
  };
  const withdraw = (id: string, text: string): IdeaAction => ({
    key: `withdraw-${id}`, title: `撤回指令 ${id}`, submitLabel: '撤回', danger: true, description: text, fields: [],
    build: () => ({ type: 'directive.withdraw', ideaId, directiveId: id }),
  });

  return <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-10">
    <div className="flex flex-wrap items-start gap-3">
      <Button size="icon" variant="ghost" aria-label="返回想法看板" title="返回想法看板" onClick={onBack}><ChevronLeft /></Button>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2"><h1 className="text-lg font-semibold text-foreground">{idea.name}</h1><StatusBadge summary={summary} /></div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono">{idea.id}</span>
          <span>发起人 {idea.sponsor?.label || '待确认'}</span>
          <span className="inline-flex items-center gap-1"><GitBranch className="size-3.5" />{idea.branch || '项目默认分支'}</span>
          <span>本期第 {summary.daysInPhase + 1} 天 · 预算 {budgetText(summary)}</span>
        </p>
      </div>
      {governor ? <div className="flex flex-wrap gap-2">
        {idea.phase === 'paused' ? <Button size="sm" onClick={() => onAction(resume)}><Play />恢复</Button> : null}
        <Button size="sm" variant="outline" onClick={() => onAction(directive)}><Send />发纠偏指令</Button>
        <Button size="sm" variant="outline" onClick={() => onAction(budget)}><SlidersHorizontal />调整预算</Button>
      </div> : null}
    </div>

    <div className="rounded-lg border border-border bg-card p-4"><PhaseTrack phase={idea.phase} pausedFrom={idea.pausedFrom} /></div>

    {open ? <Panel title={`${ideaGateLabels[open.gate]}：已申请`} actions={<div className="flex gap-2">
      {confirm ? <Button size="sm" onClick={() => onAction(confirm)}>我是发起人，确认</Button> : null}
      {review ? <Button size="sm" onClick={() => onAction(review)}>审查</Button> : null}
    </div>}>
      <ul className="space-y-1.5 text-sm">
        <li className="flex items-center gap-2"><Check className="size-4 text-ok" />服务器复查通过{open.check ? `（提交 ${open.check.commit?.slice(0, 8) ?? '未知'}，${open.check.passed}/${open.check.total}）` : ''}</li>
        <li className="flex items-center gap-2">{open.confirmation ? <Check className="size-4 text-ok" /> : <CircleDashed className="size-4 text-muted-foreground" />}
          {open.confirmation ? `${open.confirmation.by.label} 已确认 · ${dateLabel(open.confirmation.at)}` : '等发起人登录 CDS 确认'}</li>
        <li className="flex items-center gap-2"><CircleDashed className="size-4 text-muted-foreground" />{open.gate === 'iterate' ? '等研发审查并给出估算' : '等流程负责人审查'}</li>
      </ul>
      {!governor && viewer.canGovern && idea.sponsor?.id === viewer.id ? <p className="text-xs text-muted-foreground">你是发起人，审查需要由另一位成员完成。</p> : null}
    </Panel> : null}

    {summary.closingRequired ? <div className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn-soft p-4 text-sm text-warn">
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <span>预算用完或在打转。下次会话 Codex 只做收口，请发起人三选一：A {ideaClosingLabels.A}；B {ideaClosingLabels.B}；C {ideaClosingLabels.C}。</span>
    </div> : null}

    <DraftsPanel detail={detail} />

    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <Panel title={gate ? `${ideaGateLabels[gate]}检查` : '最近一次检查'} actions={report ? <span className="flex items-center gap-2 text-xs text-muted-foreground">
        <Trend values={summary.trend} label="最近几轮得分" />{report.passed}/{report.total} · {report.source === 'server' ? 'CDS 复查' : '本地上报'} · {dateLabel(report.at)}</span> : null}>
        {items.length ? <ul className="divide-y divide-border">
          {items.map(item => <CheckRow key={item.id} item={item} waived={waived.has(item.id)}
            onWaive={governor && gate && gate !== 'launch' ? () => onAction(waive(item)) : undefined} />)}
        </ul> : <p className="text-sm text-muted-foreground">还没有检查结果。Codex 提交后运行 cdscli idea check，结果会出现在这里。</p>}
      </Panel>

      <div className="flex flex-col gap-4">
        <Panel title="纠偏指令">
          {idea.directives.length ? <ul className="space-y-2">
            {[...idea.directives].reverse().map(row => <li key={row.id} className="rounded-md border border-border p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-muted-foreground">{row.id}</span>
                <span className="font-medium text-foreground">{row.type}</span>
                <span className="text-xs text-muted-foreground">{row.withdrawnAt ? '已撤回' : row.ackedAt ? '已执行' : row.active ? '待执行' : '已失效'}</span>
                {governor && row.active ? <Button size="sm" variant="ghost" className="ml-auto" onClick={() => onAction(withdraw(row.id, row.text))}>撤回</Button> : null}
              </div>
              <p className="mt-1 break-words text-muted-foreground">{row.text}</p>
              {row.baseline ? <p className="mt-1 font-mono text-xs text-muted-foreground">基线 {row.baseline.slice(0, 8)}</p> : null}
              {row.ackNote ? <p className="mt-1 text-xs text-muted-foreground">回报：{row.ackNote}</p> : null}
            </li>)}
          </ul> : <p className="text-sm text-muted-foreground">{activeDirectives.length ? '' : '没有指令。'}</p>}
        </Panel>

        <Panel title="历史">
          <ol className="space-y-2 text-sm">
            {[...idea.events].reverse().slice(0, 40).map((event, index) => <li key={`${event.at}-${index}`} className="grid grid-cols-[5.5rem_1fr] gap-2">
              <span className="text-xs text-muted-foreground">{dateLabel(event.at)}</span>
              <span className="min-w-0 break-words text-foreground">{event.text}<span className="ml-1 text-xs text-muted-foreground">{event.actor.label}</span></span>
            </li>)}
          </ol>
        </Panel>
      </div>
    </div>
  </div>;
}
