import { useMemo, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, Clock, Copy, Play, Plus, RotateCcw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { copyTextToClipboard } from '@/lib/clipboard';
import { apiUrl } from '@/lib/api';
import type { AcceptanceComparison, AcceptanceTask } from '../../../../src/acceptance-types';
import type { DesignEntry, DesignRun, DesignVersion } from '../../../../src/shared/design-workspace';
import { designActiveQuestionWays, designQuestions, designQuestionWays,
  type DesignQuestion, type DesignQuestionState, type DesignQuestionWay } from '../../../../src/shared/design-questions';
import { designDimensions } from '../../../../src/shared/design-methods';
import { feedbackDuration } from '../../../../src/shared/design-feedback';
import { DesignAcceptanceAnimation, videoChapters } from './DesignAcceptanceAnimation';
import { designArtifact, designDate, designPublisherLabel, slotNames } from './design-ui';
import './design-question-view.css';

const stateNames: Record<DesignQuestionState, string> = {
  passed: '通过', failed: '没通过', judging: '等人看', idle: '还没查', returned: '退回改写', later: '先记着',
};
const stateOrder: DesignQuestionState[] = ['failed', 'returned', 'judging', 'passed', 'idle', 'later'];
const summaryOrder: DesignQuestionState[] = ['passed', 'failed', 'judging', 'idle', 'returned', 'later'];
const filterOrder: DesignQuestionState[] = ['failed', 'judging', 'returned', 'idle', 'passed', 'later'];
const comparisonNames: Record<AcceptanceComparison, string> = {
  design: '设计稿', last: '上一版的真实页面', production: '已签收的正式版实拍',
};
const evidenceUrl = (url: string) => url.startsWith('/api/') ? apiUrl(url) : url;

export function designWayLibraryPath(project: string, way?: string) {
  return '/design?' + new URLSearchParams({ project, view: 'ways', ...(way ? { way } : {}) });
}

function countQuestions(items: readonly DesignQuestion[]) {
  const counts: Record<DesignQuestionState, number> = { passed: 0, failed: 0, judging: 0, idle: 0, returned: 0, later: 0 };
  for (const item of items) counts[item.state]++;
  return counts;
}

function QuestionStatus({ state }: { state: DesignQuestionState }) {
  return <span className="dc-mark" data-state={state}><i aria-hidden>
    {state === 'passed' ? <Check /> : state === 'failed' ? '!' : state === 'returned' ? <RotateCcw />
      : state === 'later' ? <Clock /> : null}</i><b>{stateNames[state]}</b></span>;
}

function QuestionProgress({ counts, total }: { counts: ReturnType<typeof countQuestions>; total: number }) {
  return <div className="dc-bar" role="progressbar" aria-label="已判定" aria-valuemin={0}
    aria-valuemax={Math.max(total, 1)} aria-valuenow={counts.passed + counts.failed}>
    {summaryOrder.filter(state => state !== 'idle' && counts[state] > 0).map(state =>
      <i key={state} data-state={state} style={{ width: (counts[state] / total * 100) + '%' }} />)}
  </div>;
}

type QuestionUi = { open?: boolean; note?: string; returning?: boolean; switching?: boolean };
type QuestionEditor = { ui: QuestionUi; update: (patch: QuestionUi) => void };
type QuestionDetails = (item: DesignQuestion, editor: QuestionEditor) => ReactNode;

function QuestionItem({ item, entry, version, way, openCompare, details, editor }: {
  item: DesignQuestion; entry: DesignEntry; version: DesignVersion; way?: DesignQuestionWay;
  openCompare: (screen: string, slot: string) => void;
  details?: QuestionDetails;
  editor: QuestionEditor;
}) {
  const open = Boolean(editor.ui.open);
  const result = item.result;
  const response = result?.evidence.find(row => row.kind === 'trace' && row.text);
  const endpoint = item.path && /^(?:GET|POST|PATCH|PUT|DELETE|HEAD) \/\S/.test(item.path) ? item.path : undefined;
  const actors = [
    ...(entry.reviewers ?? []), ...entry.versions.map(version => version.publisher),
    ...(entry.feedback ?? []).flatMap(thread => [thread.author, ...thread.replies.map(reply => reply.author)]),
  ];
  const displayName = (id?: string, label?: string) => id ? designPublisherLabel(label ?? actors.find(actor => actor.id === id)?.label) : undefined;
  const answerer = result?.submittedBy === 'cds:program' ? 'CDS 自动' : displayName(result?.submittedBy, result?.submittedByLabel);
  const reviewer = displayName(result?.judgedBy, result?.judgedByLabel);
  const screen = version.screens.find(screen => screen.id === item.screenId);
  const location = screen ? [...new Set([version.title, ...screen.name.split(/\s+[·›]\s+/)])] : [endpoint ?? version.title];
  const artifact = item.image ? designArtifact(entry.projectId, item.image) : undefined;
  const imageRecord = result?.evidence.find(row => row.kind === 'image' && row.url && row.marks?.length
    && (!item.image || row.url.endsWith('/artifacts/' + item.image)))
    ?? result?.evidence.find(row => row.kind === 'image' && row.url && !item.image);
  const proof = artifact ?? (imageRecord?.url ? evidenceUrl(imageRecord.url) : undefined);
  const marks = imageRecord?.marks;
  const showPair = Boolean(item.reference || proof || item.wayId === 'compare');
  const returned = item.state === 'returned' ? result?.events?.slice().reverse().find(event => event.type === 'return')?.note ?? item.actual : undefined;
  const standard = item.wayId === 'compare'
    ? '先查布局与可读性，发现缺陷就判没通过。布局通过且像素差超过 1% 时，由独立评审查看两张图并写明理由。'
    : way?.pass ?? '把实际结果和预期逐项核对。';
  const actual = item.state !== 'returned' && item.actual !== item.expect ? item.actual : undefined;
  const failedChecks = result?.assertions.filter(row => row.passed === false && row.actual !== actual
    && (item.wayId !== 'mece' || row.id !== 'observed')) ?? [];
  return <li className="dc-row" data-check-item={item.id} data-state={item.state}>
    <button className="dc-row-head" type="button" aria-expanded={open} onClick={() => editor.update({ open: !open })}>
      <QuestionStatus state={item.state} />
      <span className="dc-what"><strong>{item.title}</strong><small>
        {endpoint ? <span>{endpoint}</span> : item.slot ? <span>{slotNames[item.slot]}</span> : null}{' '}
        {returned ? <em>退回原因：{returned}</em> : !open && (item.state === 'failed' && actual
          ? <em>看到的是 {actual}</em> : <span>{item.expect}</span>)}
      </small></span>
      <span className="dc-when">
        {item.result?.from && <b>沿用 V{item.result.from.version}</b>}
        {item.wrongVersion && <b data-wrong>V{item.wrongVersion} 错过</b>}
        {answerer && item.state !== 'returned' && <small>{answerer} · {designDate(result?.submittedAt)} 查过</small>}
        {reviewer && result?.judgedAt && <small>{reviewer} · {designDate(result.judgedAt)} 判定</small>}
      </span>
      <span className="dc-shot" data-empty={!proof && !response || undefined}>{!open && (proof
        ? <img src={proof} alt="" referrerPolicy="no-referrer" loading="lazy" />
        : <small>{endpoint ? response ? '有返回' : '没返回' : response ? '有记录' : '没截图'}</small>)}</span>
      <ChevronDown className="dc-flip" aria-hidden />
    </button>{open && <div className="dc-detail">
      {showPair && <div className="dc-pair" data-viewport={item.slot?.split('-')[0]}>
        <figure>{item.reference ? <a href={designArtifact(entry.projectId, item.reference)} target="_blank" rel="noreferrer">
          <img src={designArtifact(entry.projectId, item.reference)} alt="对照图" loading="lazy" /></a>
          : <span className="dc-nothing">还没拍</span>}
          <figcaption>{item.wayId === 'compare' ? comparisonNames[item.comparison ?? 'design'] : '设计稿'}</figcaption>
        </figure>
        <figure>{proof ? <a href={proof} target="_blank" rel="noreferrer">
          <img src={proof} alt="真实页面" referrerPolicy="no-referrer" loading="lazy" />
          {marks?.map(({ x, y, w, h }, index) => <i aria-hidden className="dc-ring" key={index}
            style={{ left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' }} />)}
        </a> : <span className="dc-nothing">还没拍</span>}
          <figcaption>真实页面{marks?.length ? ' · 圈出的是要看的地方' : ''}</figcaption>
        </figure>
        {item.wayId === 'compare' && (item.comparison ?? 'design') === 'design' && item.screenId && item.slot && <button
          type="button" className="ep-link" onClick={() => openCompare(item.screenId!, item.slot!)}>打开对照画布</button>}
      </div>}
      <div className="dc-detail-info">
        {item.wayId !== 'mece' && <p className="dc-path" aria-label="怎么走">{location.map((name, index) =>
          <span key={name}>{index > 0 && <ChevronRight aria-hidden />}{name}</span>)}</p>}
        {item.steps?.length ? <ol className="dc-question-steps">{item.steps.map((step, index) =>
          <li key={index}>{step.action}<small>应该看到 {step.expected}</small></li>)}</ol> : null}
        <dl className="dc-facts">
          {!item.steps?.length && <><dt>应该看到</dt><dd>{item.expect}</dd></>}
          {actual && <><dt>{result?.judgeNote ? '判定理由' : '实际看到'}</dt><dd>{actual}</dd></>}
          <dt>怎么判</dt><dd>{standard}</dd>
        </dl>
        {item.state === 'failed' && failedChecks.length > 0 &&
          <ul className="dc-question-steps" aria-label="未通过的检查">
            {failedChecks.map(row => <li key={row.id} data-state="failed">{row.actual}</li>)}</ul>}
        {Boolean(result?.events?.some(event => event.note !== returned && event.note !== actual)) &&
          <ol className="dc-question-steps" aria-label="判定和退回记录">
            {result?.events?.filter(event => event.note !== returned && event.note !== actual).map((event, index) =>
              <li key={event.at + index}>{event.note}<small>{designDate(event.at)}</small></li>)}
          </ol>}
        {result?.evidence.filter(row => row.url && row.kind !== 'image').map((row, index) =>
          <a key={index} className="ep-link" href={evidenceUrl(row.url!)} target="_blank" rel="noreferrer">{row.caption}</a>)}
        {details?.(item, editor)}
      </div>
    </div>}
  </li>;
}

function RoundProgress({ entry, task, run, items }: {
  entry: DesignEntry; task?: AcceptanceTask; run: DesignRun; items: DesignQuestion[];
}) {
  const counts = countQuestions(items);
  const answered = items.length - counts.idle - counts.returned;
  const judged = counts.passed + counts.failed;
  const activity = [run.createdAt, ...items.flatMap(item => [item.result?.submittedAt, item.result?.judgedAt, item.result?.events?.at(-1)?.at])]
    .filter((at): at is string => Boolean(at)).sort().at(-1) ?? run.createdAt;
  const elapsed = Math.max(0, Date.now() - Date.parse(activity));
  const rows = [
    { id: 'ask', name: '列检查项', detail: counts.returned ? `${counts.returned} 项被退回` : `${items.length} 项，已锁定`,
      owner: counts.returned ? task?.startedByLabel ?? '列检查项的人' : '', limit: 48, done: !counts.returned },
    { id: 'answer', name: '查', detail: `${answered}/${items.length}`,
      owner: counts.idle ? task?.lease?.agentName ?? '实现方' : '', limit: 4, done: !counts.idle },
    { id: 'judge', name: '判定', detail: `${judged}/${answered}`,
      owner: counts.judging ? entry.reviewers?.[0]?.label ?? '评审人' : '', limit: 48, done: !counts.judging && answered > 0 },
    { id: 'wrong', name: '易错清单', detail: counts.failed ? `${counts.failed} 项，以后每一版都查` : '没有易错项', owner: '', limit: 0,
      done: !counts.idle && !counts.judging && !counts.returned },
  ];
  return <ol className="dc-steps" aria-label="走到哪一步">{rows.map((row, index) => <li key={row.id} data-step={row.id}
    data-done={row.done || undefined} data-turn={Boolean(row.owner) || undefined}>
    <b>{row.done ? <Check aria-label="做完" /> : index + 1}</b><span><strong>{row.name}</strong><small>{row.detail}</small>
      {row.owner && <small className="dc-turn">轮到 {row.owner} · {elapsed > row.limit * 3_600_000
        ? <em>超时 {feedbackDuration(elapsed - row.limit * 3_600_000)}</em>
        : `已 ${feedbackDuration(elapsed)}，限 ${feedbackDuration(row.limit * 3_600_000)}`}</small>}</span>
  </li>)}</ol>;
}

export function DesignQuestionActions({ item, actorId, canReview, canWrite, allowReask, busy, send, editor }: {
  item: DesignQuestion; actorId?: string; canReview: boolean; canWrite: boolean; busy: boolean;
  allowReask?: boolean;
  send: (command: string, fields: Record<string, unknown>) => Promise<boolean>;
  editor: QuestionEditor;
}) {
  const { note = '', switching = false } = editor.ui;
  const returning = Boolean(editor.ui.returning && item.state !== 'returned');
  const canJudge = canReview && item.state === 'judging' && item.result?.submittedBy !== actorId
    && (!item.result?.comparisonReview || item.result.comparisonReview.capturedBy !== actorId);
  const canReask = canWrite && allowReask && item.state === 'returned';
  const perform = async (command: string, fields: Record<string, unknown>) => {
    if (await send(command, { ...fields, itemId: item.id })) editor.update({ note: '', returning: false, switching: false });
  };
  if (!canWrite && !canJudge) return null;
  return <div className="dc-answer-actions">
    {item.type === 'image' && canWrite && item.state !== 'returned'
      && (item.comparisons?.length || item.comparison === 'last') ? <div className="dc-versus">
      <button type="button" className="ep-link" data-action="versus-change" aria-expanded={switching}
        onClick={() => editor.update({ switching: !switching })}>换一个比</button>
      {switching && <select aria-label="换一个比" value={item.comparison ?? 'design'} disabled={busy}
        onChange={event => void perform('acceptance.versus', { versus: event.target.value })}>
        {(['design', ...new Set([...(item.comparisons ?? []), ...(item.comparison === 'last' ? ['last'] : [])])] as AcceptanceComparison[])
          .map(source => <option key={source} value={source}>{comparisonNames[source]}</option>)}
      </select>}</div> : null}
    <div className="dc-judge" data-form={canJudge || canReask || returning || undefined}>
      {(canJudge || canReask || returning) && <label>
        {returning ? '退回原因' : canReask ? '这项改了什么' : '判定理由'}
        <textarea value={note} rows={2} maxLength={2000}
          placeholder={returning ? '写明这项哪里写得不对' : canReask ? '写明这项改了什么' : '写明看到了什么和这样判定的原因'}
          onChange={event => editor.update({ note: event.target.value })} />
      </label>}
      <div className="dc-act">
      {returning ? <button type="button" className="ep-button" disabled={busy || !note.trim()}
        onClick={() => void perform('acceptance.return', { reason: note.trim() })}>确认退回</button> : canReask
        ? <button type="button" className="ep-button" data-action="reask" disabled={busy || !note.trim()}
          onClick={() => void perform('acceptance.reask', { note: note.trim() })}>重新查</button> : canJudge ? <>
          <button type="button" className="ep-button" data-action="judge-fail" disabled={busy || !note.trim()}
            onClick={() => void perform('acceptance.judge', { actual: note.trim(), state: 'failed' })}>没通过</button>
          <button type="button" className="ep-button ep-button--primary" data-action="judge-pass" disabled={busy || !note.trim()}
            onClick={() => void perform('acceptance.judge', { actual: note.trim(), state: 'passed' })}>{item.result?.comparisonReview && item.wayId === 'compare' ? '接受差异' : '通过'}</button>
        </> : null}
      {canWrite && item.state !== 'returned' && <button type="button" className="ep-link"
        onClick={() => editor.update({ returning: !returning, note: '' })}>{returning ? '取消' : '这项写得不对'}</button>}
      </div>
    </div>
  </div>;
}

function QuestionGroup({ name, hint, items, limit, entry, version, methods, openCompare, details, onOpenWay, editorFor }: {
  name: string; hint?: string; items: DesignQuestion[]; limit: number; entry: DesignEntry;
  version: DesignVersion; methods: DesignQuestionWay[]; onOpenWay?: () => void;
  openCompare: (screen: string, slot: string) => void; details?: QuestionDetails;
  editorFor: (id: string) => QuestionEditor;
}) {
  const [expanded, setExpanded] = useState(false);
  const counts = countQuestions(items);
  const shown = expanded ? items : items.filter((item, index) => index < limit || editorFor(item.id).ui.open);
  return <section className="dc-group" aria-label={name}><header><h4>{name}{hint && <small>{hint}</small>}</h4>
    <span className="dc-count"><b>{counts.passed}</b>/{items.length} 通过{counts.failed > 0 && <em>{counts.failed} 项没通过</em>}</span>
    <QuestionProgress counts={counts} total={items.length} />{onOpenWay && <button type="button" className="ep-link" data-action="open-kind"
      onClick={onOpenWay}>怎么查的<ChevronRight aria-hidden /></button>}</header>
    <ul className="dc-list">{shown.map(item =>
      <QuestionItem key={item.id} item={item} entry={entry} version={version} way={methods.find(way => way.id === item.wayId)}
        openCompare={openCompare} details={details} editor={editorFor(item.id)} />)}</ul>
    {(expanded && items.length > limit || shown.length < items.length) && <button type="button" className="ep-link dc-more" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '再看 ' + (items.length - shown.length) + ' 项'}<ChevronDown aria-hidden /></button>}
  </section>;
}

function CoverageDimensions({ items }: { items: DesignQuestion[] }) {
  const dimensions = Object.entries(designDimensions).map(([id, title]) => {
    const rows = items.filter(item => item.dimension === id);
    return { id, title, total: rows.length, covered: rows.filter(item => item.state === 'passed').length,
      missing: rows.filter(item => item.state === 'failed').length };
  });
  const measures = [['total', '可能出的问题'], ['covered', '有检查项管着'], ['missing', '漏了']] as const;
  return <div className="dc-dims"><table><thead><tr><th>六个方面</th>
    {dimensions.map(row => <th key={row.id} scope="col">{row.title}</th>)}</tr></thead><tbody>
    {measures.map(([key, label]) => <tr key={key}><th scope="row">{label}</th>{dimensions.map(row =>
      <td key={row.id} data-bad={key === 'missing' && row.missing > 0 || undefined}>{row[key] || '–'}</td>)}</tr>)}
  </tbody></table><dl>{dimensions.map(row => <div key={row.id}><dt>{row.title}</dt>
    <dd data-bad={row.missing > 0 || undefined}>{row.total ? `${row.total} 个问题，${row.covered} 个已覆盖${row.missing ? `，漏了 ${row.missing} 个` : ''}` : '没有已登记的问题'}</dd>
  </div>)}</dl></div>;
}

type Props = {
  entry: DesignEntry;
  version: DesignVersion;
  run?: DesignRun;
  /** 检查项锁定后，由任务服务提供正在执行的检查项。 */
  lockedQuestions?: DesignQuestion[];
  lockedWays?: DesignQuestionWay[];
  availableWays?: DesignQuestionWay[];
  active?: string | null;
  busy: boolean;
  startAllowed: boolean;
  changeMethod: (method: string) => void;
  openCompare: (screen: string, slot: string) => void;
  onStart: (scope: 'all' | 'changed') => void;
  onPrepare?: () => void;
  onEnable?: (method: string) => Promise<boolean>;
  onDisable?: (method: string) => void;
  onReplay?: () => void;
  onAddQuestion?: (method: string) => void;
  readiness?: ReactNode;
  verdict?: string;
  actions?: ReactNode;
  targetOptions?: ReactNode;
  roundTarget?: ReactNode;
  questionDetails?: QuestionDetails;
  showAdd?: boolean;
  onOpenAdd?: (open: boolean) => void;
  replayable?: number;
  copyHandoff?: boolean;
  round?: AcceptanceTask;
  readNotice?: ReactNode;
  runDetails?: ReactNode;
  children?: ReactNode;
};

export function DesignQuestionView({ entry, version, run, lockedQuestions, lockedWays, availableWays = designQuestionWays, active, busy, startAllowed,
  changeMethod, openCompare, onStart, onPrepare, onEnable, onDisable, onReplay, onAddQuestion, readiness, verdict,
  actions, targetOptions, roundTarget, questionDetails, children, showAdd, onOpenAdd, replayable, copyHandoff, round, readNotice, runDetails }: Props) {
  const methods = lockedWays ?? designActiveQuestionWays(entry, version, run, availableWays);
  const method = methods.find(way => way.id === active);
  const allItems = useMemo(() => lockedQuestions ?? designQuestions(entry, version, run, undefined, availableWays),
    [lockedQuestions, entry, version, run, availableWays]);
  const counts = countQuestions(allItems);
  const [guideOpen, setGuideOpen] = useState(() => {
    try { return localStorage.getItem('cds-design-question-guide') !== 'closed'; } catch { return true; }
  });
  const [filter, setFilter] = useState<DesignQuestionState | 'all'>('all');
  const [groupBy, setGroupBy] = useState('way');
  const [questionsUi, setQuestionsUi] = useState<Record<string, QuestionUi>>({});
  const editorFor = (id: string): QuestionEditor => {
    const key = [entry.projectId, entry.id, version.version, run?.id ?? 'plan', id].join(':');
    return { ui: questionsUi[key] ?? {}, update: patch =>
      setQuestionsUi(former => ({ ...former, [key]: { ...former[key], ...patch } })) };
  };
  const [localAdd, openLocalAdd] = useState(false);
  const adding = showAdd ?? localAdd;
  const setAdding = onOpenAdd ?? openLocalAdd;
  const [scope, changeScope] = useState<'all' | 'changed'>('changed');
  const [copied, setCopied] = useState(false);
  const [nextMethod, setNextMethod] = useState<{ taskId: string; name: string }>();
  // 读取异常时隐藏检查和提交入口，保留同轮已展开的检查项与未送出的意见。
  if (readNotice) return readNotice;
  const select = (id: string) => { setFilter('all'); changeMethod(id); };
  const toggleGuide = () => {
    setGuideOpen(!guideOpen);
    try { localStorage.setItem('cds-design-question-guide', guideOpen ? 'closed' : 'open'); } catch { /* 只在本次查看生效 */ }
  };
  const inScope = method ? allItems.filter(item => item.wayId === method.id) : allItems;
  const visible = inScope.filter(item => filter === 'all' || item.state === filter)
    .sort((left, right) => stateOrder.indexOf(left.state) - stateOrder.indexOf(right.state));
  const goals = version.goals ?? [];
  const byScreen = method?.id === 'visual' && inScope.length > 12 || !method && groupBy === 'screen';
  const groups = (byScreen ? [...version.screens.map(screen => ({ id: screen.id, name: screen.name,
    hint: screen.viewport === 'phone' ? '手机' : '桌面', items: visible.filter(item => item.screenId === screen.id) })),
    { id: 'no-screen', name: '未绑定画面的检查项', items: visible.filter(item => !item.screenId) }]
    : method ? [{ id: method.id, name: method.name, items: visible }]
      : groupBy === 'goal' ? [...goals.map(goal => ({ id: goal.id, name: goal.goal, hint: goal.doneWhen,
        items: visible.filter(item => item.wayId !== 'mece' && item.ruleIds?.some(id => goal.items.includes(id))) })),
      { id: 'no-goal', name: '每一版都查的检查项', items: visible.filter(item => item.wayId !== 'mece'
        && !goals.some(goal => goal.items.some(id => item.ruleIds?.includes(id)))) }]
        : methods.map(way => ({ id: way.id, name: way.name, hint: way.ask, items: visible.filter(item => item.wayId === way.id) })))
    .filter(group => group.items.length > 0);
  const latest = [...new Map(availableWays.slice().sort((left, right) => left.version - right.version)
    .map(way => [way.id, way])).values()];
  const nextWays = designActiveQuestionWays(entry, version, undefined, availableWays);
  const available = latest.filter(way => !nextWays.some(method => method.id === way.id));
  const methodCount = countQuestions(inScope);
  const waiting = counts.idle;
  const replay = round?.replay;
  const replayInProgress = Boolean(replay && !replay.finishedAt && Date.now() - Date.parse(replay.startedAt) < 2 * 60 * 60_000);
  const plan = version.roundPreview;
  const planned = plan?.total ?? allItems.length + methods.filter(way => way.project).reduce((sum, way) => sum + (way.questionCount ?? 0), 0);
  const suggested = scope === 'changed' ? plan : undefined;
  const points = suggested?.fromVersion === version.version - 1 ? version.highlights : undefined;
  const changed = suggested?.changedScreens ?? (points && [...(points.newScreens ?? []), ...(points.changes ?? []).flatMap(row => row.screens)]);
  const changedNames = version.screens.filter(screen => changed?.includes(screen.id)).map(screen => screen.name);
  const panel = method?.id ?? 'overview';
  const tabs = [{ id: 'overview', name: '总览' }, ...methods];
  const groupings = [['way', '按方式'], ['screen', '按画面'], ...(goals.length ? [['goal', '按目标']] : [])];
  const filterButtons = <div className="dc-filter" role="group" aria-label="按结果筛选">
    <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部 <small>{inScope.length}</small></button>
    {filterOrder.filter(state => ['failed', 'passed', 'idle'].includes(state) || filter === state || methodCount[state] > 0)
      .map(state => <button key={state} type="button" data-filter={state} aria-pressed={filter === state}
      onClick={() => setFilter(state)}>{stateNames[state]} <small>{methodCount[state]}</small></button>)}
  </div>;
  return <section className="dw-acceptance dw-ac dc-workspace" data-objective data-question-round>
    <div className="dc-tabbar">
      <div className="dc-tabs" role="tablist" aria-label="验收方式">
        {tabs.map((way, index) => {
          const items = way.id === 'overview' ? allItems : allItems.filter(item => item.wayId === way.id);
          return <button key={way.id} id={'dw-ac-tab-' + way.id} type="button" role="tab" aria-selected={panel === way.id}
            data-check={way.id} aria-controls="dw-ac-method-panel" tabIndex={panel === way.id ? 0 : -1} onClick={() => select(way.id)}
            onKeyDown={event => {
              const target = ({ ArrowLeft: tabs[(index + tabs.length - 1) % tabs.length], ArrowRight: tabs[(index + 1) % tabs.length],
                Home: tabs[0], End: tabs.at(-1) } as Record<string, typeof way | undefined>)[event.key];
              if (!target) return;
              event.preventDefault();
              select(target.id);
              document.getElementById('dw-ac-tab-' + target.id)?.focus();
            }}>{way.name}<small>{items.length ? `${items.filter(item => item.state === 'passed').length}/${items.length}` : '0'}</small></button>;
        })}
      </div>
      {onEnable && <button className="ep-link dc-add-way" type="button" data-action="add-way" onClick={() => setAdding(true)}>
        <Plus aria-hidden />加验收方式</button>}
    </div>
    {round && nextMethod?.taskId === round.id && <p role="status" className="dc-note">下一轮开始查「{nextMethod.name}」。</p>}
    <div className="dc-panel" id="dw-ac-method-panel" role="tabpanel" aria-labelledby={'dw-ac-tab-' + panel}>
      {children ?? (method ? <div className="dc" data-page={method.id}>
        <section className="dc-why" data-kind={method.id}>
          <header><button type="button" aria-expanded={guideOpen} data-action="guide-toggle" onClick={toggleGuide}>
            <ChevronDown aria-hidden className="dc-flip" /><h3>{method.name}：{method.ask}</h3>
            <small>{guideOpen ? '收起原理' : '看原理'}</small>
          </button>{onDisable && <button type="button" className="ep-link" data-action="disable-method"
            onClick={() => onDisable(method.id)} disabled={busy || !nextWays.some(way => way.id === method.id)}>这一版不查</button>}</header>
          {guideOpen && <div className="dc-why-body">
            <DesignAcceptanceAnimation title={method.name} compact chapters={videoChapters([{ key: method.id, name: method.name }])} />
            <dl><dt>查什么</dt><dd>{method.what}</dd>
              <dt>怎么做</dt><dd><ol>{method.how.map(step => <li key={step}>{step}</li>)}</ol></dd>
              <dt>怎么算通过</dt><dd>{method.pass}</dd>
              <dt>谁查谁判定</dt><dd>{method.who} <Link className="ep-link" to={designWayLibraryPath(entry.projectId, method.id)}>判法、技能和谁维护</Link></dd>
            </dl>
            {method.id === 'mece' && <CoverageDimensions items={inScope} />}
          </div>}
        </section>
        <div className="dc-tools">{filterButtons}{onAddQuestion && ['smoke', 'flow', 'regress'].includes(method.id)
          ? <button type="button" className="ep-button ep-button--primary" data-action="test-add" onClick={() => onAddQuestion(method.id)}><Plus aria-hidden />加一项检查</button>
          : <small className="dc-made">检查项从哪来：{method.make}</small>}</div>
        {groups.map(group => <QuestionGroup key={panel + '/' + group.id} {...group} limit={byScreen ? 4 : 30}
          entry={entry} version={version} methods={methods} openCompare={openCompare} details={questionDetails} editorFor={editorFor} />)}
        {!visible.length && <p className="dc-empty">当前筛选没有检查项。</p>}
      </div> : !run ? (() => {
        const planRows = methods.map(way => ({
          way,
          count: suggested
            ? suggested.byWay[way.id] ?? 0
            : way.questionCount ?? allItems.filter(item => item.wayId === way.id).length,
        }));
        const activePlanRows = planRows.filter(row => row.count > 0);
        const skippedPlanRows = planRows.filter(row => row.count <= 0);
        return <section className="dc dc-choose" data-design-panel="round" data-scope={suggested ? 'changed' : 'all'}>
        <header><h3>V{version.version} 还没查，这一轮查 {suggested ? suggested.total - suggested.proposedReuse : planned} 项</h3>
          <p>{suggested ? `只查有变化的。其余 ${suggested.proposedReuse} 项会复拍核对，画面相同就沿用 V${suggested.fromVersion}。`
            : version.roundPreview ? `全部重新查。V${version.roundPreview.fromVersion} 的截图留在那一版。`
              : `已启用 ${activePlanRows.length} 种验收方式${skippedPlanRows.length > 0 ? `（${skippedPlanRows.map(row => row.way.name).join('、')}本版无关联项，免检）` : ''}。`}</p></header>
        <ul className="dc-plan">{activePlanRows
          .map(({ way, count }) => <li key={way.id}><strong>{way.name}</strong><span>{way.ask}</span><b>{count} 项</b></li>)}</ul>
        {suggested && <ul className="dc-round-reasons">
          <li>{changedNames.length ? `改到的画面重新查：${changedNames.join('、')}` : '改到的和新加的画面重新查'}</li>
          <li>冒烟、历史易错和以前没通过的检查项，每一版都重新查</li>
          <li>没改的画面自动再拍，和上次一致才沿用，画面有变化就重新查</li>
        </ul>}
        <footer>{(readiness || roundTarget) && <div className="dc-round-meta">{readiness}{roundTarget}</div>}
          {plan && <button type="button" className="ep-link" data-action="round-scope"
            onClick={() => changeScope(scope === 'all' ? 'changed' : 'all')}>{scope === 'all'
              ? `改成只查有变化的（${plan.total - plan.proposedReuse} 项）` : `改成全部重新查（${plan.total} 项）`}</button>}
          {targetOptions && <details className="dc-target"><summary>更换验收环境</summary>{targetOptions}</details>}
          <button type="button" data-action={onPrepare ? 'round-first' : 'round-start'} className="ep-button ep-button--primary"
            disabled={busy || !(startAllowed || onPrepare)} onClick={onPrepare ?? (() => onStart(suggested ? 'changed' : 'all'))}><Play aria-hidden />
            {onPrepare ? '定为实施版本' : '开始'}</button>
        </footer>
      </section>;
      })() : <div className="dc">
        <header className="dc-top">
          <div className="dc-total"><h3>V{version.version} 一共 {allItems.length} 项检查</h3>
            <p>{summaryOrder.filter(state => ['passed', 'failed', 'idle'].includes(state) || counts[state] > 0)
              .map(state => <span key={state}><QuestionStatus state={state} /> <b>{counts[state]}</b></span>)}</p>
            <QuestionProgress counts={counts} total={allItems.length} />
            <small className="dc-round">{round?.scope === 'changed' ? `只查有变化的，已沿用 ${Object.keys(round.carried ?? {}).length} 项 · `
              : '全部重新查，不沿用以前的截图 · '}
              {round?.startedByLabel ? round.startedByLabel + ' · ' : ''}{designDate(run.createdAt)} 开始</small>
          </div>
          <div className="dc-go"><strong>{verdict}</strong>
            {replayInProgress && <p role="status">正在取证，查完的检查项会自动更新</p>}
            {replay?.finishedAt && !!replay.remaining && <p role="status">{replay.problem ?? `${replay.remaining} 项待补证据，可交给智能体继续处理`}</p>}
            <div className="dc-act">{onReplay && (replayable ?? waiting) > 0 && <button type="button" className="ep-button ep-button--primary" data-action="check-auto"
              disabled={busy || replayInProgress} onClick={onReplay}><Play aria-hidden />让机器查 {replayable ?? waiting} 项</button>}
            {waiting > 0 && copyHandoff && <button type="button" className="ep-link dc-say" onClick={async () => {
              try { await copyTextToClipboard('/cds 查 ' + entry.id + ' V' + version.version + ' 还没查的检查项'); setCopied(true); }
              catch { setCopied(false); }
            }}><Copy aria-hidden />{copied ? '已复制' : '交给智能体查'}</button>}</div>
            {(readiness || counts.failed > 0) && <ul className="dc-left">
              {readiness && <li>{readiness}</li>}{counts.failed > 0 && <li>{counts.failed} 项没通过</li>}</ul>}
          </div>
          <RoundProgress entry={entry} task={round} run={run} items={allItems} />
        </header>
        <div className="dc-tools">{filterButtons}<div className="dc-by" role="group" aria-label="分组">{groupings.map(([id, label]) =>
          <button type="button" key={id} data-by={id === 'way' ? 'kind' : id} aria-pressed={groupBy === id} onClick={() => setGroupBy(id)}>{label}</button>)}</div></div>
        {groups.map(group => <QuestionGroup key={groupBy + '/' + group.id} {...group} limit={4}
          entry={entry} version={version} methods={methods} openCompare={openCompare} details={questionDetails} editorFor={editorFor}
          onOpenWay={groupBy === 'way' ? () => select(group.id) : undefined} />)}
        {!visible.length && <p className="dc-empty">当前筛选没有检查项。</p>}
        {round?.summary.gate === 'pass' && onEnable && available.length > 0 && <p className="dc-more-strict">还可以复查更多方面。{' '}
          <button type="button" className="ep-link" onClick={() => setAdding(true)}>加验收方式</button></p>}
        {actions || startAllowed || runDetails ? <details className="dc-rest" open={actions ? true : undefined}>
          <summary>部署、重跑与签收</summary>
          <div className="dc-act">{runDetails}{actions}
            {round?.report && <Link className="ep-link" to={entry.projectId
              ? `/reports?project=${encodeURIComponent(entry.projectId)}&report=${encodeURIComponent(round.report.id)}`
              : round.report.url}>查看视觉验收报告</Link>}
            {startAllowed && <details className="dc-target"><summary>开始新一轮</summary>
              {targetOptions}<label>本轮范围<select aria-label="本轮范围" value={scope} onChange={event => changeScope(event.target.value === 'all' ? 'all' : 'changed')}>
                <option value="changed">只查有变化的</option><option value="all">全部重新查</option>
              </select></label><button type="button" className="ep-button" disabled={busy} onClick={() => onStart(scope)}>开始</button></details>}
          </div></details> : null}
      </div>)}
    </div>
    {adding && onEnable && <Dialog open onOpenChange={setAdding}><DialogContent className="dw-modal dw-surface dc-ways-dialog" data-design-panel="add-way">
      <DialogTitle>加验收方式</DialogTitle><DialogDescription>{round ? '这一轮的检查项已锁定，方式变更会在新一轮生效。' : '选择这一版还想查的内容。'}</DialogDescription>
      <ul className="dc-plan">{available.map(way => {
        const count = way.questionCount ?? designQuestions(entry, version, undefined, way.id).length;
        return <li key={way.id}><strong>{way.name}</strong><span>{way.ask}<br />
          <small>{way.who} · {count > 0 ? `增加 ${count} 项` : '加上后由技能列检查项'}</small></span>
          <button type="button" className="ep-button" disabled={busy} onClick={async () => {
            if (!await onEnable(way.id)) return;
            setAdding(false);
            if (round) setNextMethod({ taskId: round.id, name: way.name });
            else select(way.id);
          }}>加上</button>
        </li>;
      })}</ul>
      {available.length === 0 && <p className="dc-empty">所有的验收方式都用上了。</p>}
      <Link className="ep-link" to={designWayLibraryPath(entry.projectId)}>看全部验收方式和判法</Link>
    </DialogContent></Dialog>}
  </section>;
}
