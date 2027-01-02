import { recordSnapshot } from './record-snapshot';
import { useId, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { flushSync } from 'react-dom';
import { Archive, ArrowRight, ArrowUp, BookOpen, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleX, Clock3, Code2, CornerUpLeft, Diamond,
  GitBranch, GitFork, History, Images, Layers, List, Map as MapIcon, MessagesSquare, Network, PenTool, ScanEye, Search, ShieldCheck, SlidersHorizontal, Target, User, X } from 'lucide-react';
import type { DesignEntry, DesignRequirement, DesignRun, DesignVersion } from '../../../../src/shared/design-workspace';
import type { RecordProgress, RecordTrace } from '../../../../src/shared/design-record';
import { coeditOutcomes } from '../../../../src/shared/design-feedback';
import { designArtifact } from './design-ui';
import { ReadableNotes } from './DesignMarkdown';
import { coeditsByRegion, type CoeditNote, deploymentFor, mentionedRuns, missingChecks, nextStep, recordGroups, roundFacts, roundQuotes, slotNames, type Group, type Line, type TraceLink } from './record-model';
import { cleanPlainHeadline } from '../../../../src/shared/engineering-planning-text';
import { DesignArchive } from './DesignArchive';
import './record-timeline.css';

const stamp = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const date = (at: string) => Number.isFinite(Date.parse(at)) ? stamp.format(new Date(at)) : '';
// 摘要位于按钮内，只保留可读文字。原话、代码和链接在详情中按原文渲染。
const plain = (text: string) => text.replace(/^[ \t]*#{1,6}\s+/gm, '')
  .replace(/\[([^\]\n]+)\]\([^\n)]+\)/g, '$1').replace(/[\x60]+([^\x60\n]+)[\x60]+/g, '$1')
  .replace(/(\*\*|__)([^\n]+?)\1/g, '$2');
function brief(text: string) {
  const chars = Array.from(plain(text.trim().split('\n')[0]));
  if (chars.length <= 100) return chars.join('');
  const head = chars.slice(0, 100).join('');
  // 优先保留完整短句，找不到自然断点时仍明确标出省略。
  const boundary = head.search(/[。！？；，、\s][^。！？；，、\s]*$/u);
  return (boundary >= 50 ? head.slice(0, boundary) : head).trimEnd() + '…';
}
const pageSize = 20;
const pageOf = (index: number) => Math.floor(Math.max(0, index) / pageSize);
const roleName = (who: string) => who === '实现' ? '实现人员' : who === '实现或负责人' ? '实现人员或负责人' : who;
function Role({ who }: { who: string }) {
  const Icon = who.startsWith('设计') ? PenTool : who.startsWith('实现') ? Code2 : who === '审查' ? ScanEye : User;
  return <span className="rt-role" data-role={who === '设计智能体' ? '设计' : who === '实现智能体' ? '实现' : who}><Icon />{roleName(who)}</span>;
}
const progressNames = {
  requested: '仅提出验收要求', implemented: '已实现，待验收', accepted: '已验收',
  partial: '证据不全', failed: '验收未通过', invalid: '证据无效', excluded: '本轮不适用',
} satisfies Record<RecordProgress['stage'], string>;

function ProgressLabel({ progress }: { progress: RecordProgress }) {
  const { stage } = progress;
  const Icon = stage === 'accepted' ? CircleCheck : stage === 'implemented' ? Clock3
    : stage === 'failed' || stage === 'invalid' ? CircleX : CircleDashed;
  return <span className="rt-stage" data-stage={stage}><Icon />{progressNames[stage]}</span>;
}

function activeProgress(trace: RecordTrace) {
  return !trace.historical && !trace.retired ? trace.progress : undefined;
}

function TraceSummary({ line, explain = false }: { line: Line; explain?: boolean }) {
  return line.traces?.map(({ fact, trace }) => {
    const progress = activeProgress(trace);
    const ids = trace.items.filter(item => !progress || progress.stage === 'excluded' || item.progress?.stage !== 'excluded')
      .map(item => item.id).join('、');
    const owner = trace.owner !== '无' ? ' · ' + roleName(trace.owner) + '跟进' : '';
    return <span className="rt-trace" key={fact.id}>
      {progress ? <>
        <ProgressLabel progress={progress} />
        <span>验收项 {ids}{progress.stage === 'requested' ? owner : ''}</span>
        {explain && <span className="rt-why">{progress.reason}</span>}
      </> : <>
        {ids && <>{trace.retired ? '原关联' : trace.historical ? '历史验收项' : '验收项'} {ids}{owner} · </>}{trace.result}
      </>}
    </span>;
  });
}

function ProgressDetail({ progress }: { progress: RecordProgress }) {
  const steps = ['requested', 'implemented', 'accepted'] as const;
  return <div className="rt-progress">
    <div><ProgressLabel progress={progress} />{progress.reason}</div>
    {steps.some(step => step === progress.stage) && <ol aria-label="验收项进度">
      {steps.map((step, i) => <li key={step} aria-current={progress.stage === step ? 'step' : undefined}>
        {['提出要求', '各端实现取证', '独立复验通过'][i]}
      </li>)}
    </ol>}
  </div>;
}

function TraceDetail({ link, entry, open }: {
  link: TraceLink; entry: DesignEntry; open?: (run: DesignRun, key?: string) => void;
}) {
  const { trace, fact } = link;
  const progress = activeProgress(trace);
  const run = entry.runs.find(row => row.id === trace.runId && row.version === fact.version &&
    (!trace.commit || trace.commit === row.commit));
  const version = entry.versions.find(row => row.version === fact.version);
  const overall = progress && version && (run || entry.recordDeployment?.version === version.version)
    ? nextStep(entry, version, run) : undefined;
  const owner = overall?.first ?? trace.owner;
  const shots = Object.entries(run?.visual ?? {});
  return <section className="rt-trace-detail">
    {progress && <ProgressDetail progress={progress} />}
    <div className="rt-flow"><b>{trace.historical && '历史记录 · '}V{fact.version} {trace.retired ? '计划变更' : progress ? '整轮进度' : '验收结果'}　{overall?.headline ?? (progress && !trace.runId ? '尚未开始验收' : trace.result)}</b>
      {owner !== '无' && <span>{roleName(owner)}跟进</span>}</div>
    {overall && <p>{overall.reason}</p>}
    {trace.next && <p>{trace.retired ? '变更说明' : '下一步'}　{overall?.action ?? trace.next}</p>}
    {!trace.items.length && <p>原提议未关联验收项。</p>}
    {trace.items.map(item => <div className="rt-item" key={item.id}>
      <b>{item.id} · {progress && item.progress ? progressNames[item.progress.stage] : item.result}</b>　{item.rule}
      {progress && item.progress && trace.items.length > 1 && <p>{item.progress.reason}</p>}
      {item.slots.map(cell => {
        const shot = cell.imageId && shots.find(([key, row]) => key.endsWith('/' + cell.slot) && row?.imageId === cell.imageId);
        return <div className="rt-cell" key={cell.slot}>
          <span>{slotNames[cell.slot] ?? cell.slot} · {cell.gap === 'check' ? '已有截图，缺本项检查记录' : cell.status}</span>
          {cell.actual && <span>{cell.actual}</span>}
          {shot && run && open && <button onClick={() => open(run, shot[0])}><Images />查看图证</button>}
        </div>;
      })}
    </div>)}
    {run && <div className="rt-links">
      <span>整轮{run.signed ? '已签收' : '未签收'} · 构建 {run.commit.slice(0, 10)}</span>
      {open && shots.some(([, row]) => row?.imageId || row?.referenceImageId) &&
        <button onClick={() => open(run)}><Images />查看同轮图证</button>}
    </div>}
  </section>;
}

// 窄屏把长篇记录与操作分开。按钮以原文为无障碍名称，点整条内容也可查看。
function RecordExcerpt({ narrowRecord, className = '', children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { narrowRecord: boolean }) {
  const id = useId();
  if (!narrowRecord) return <button {...props} className={className}>{children}</button>;
  return <span className={`rt-excerpt ${className}`}>
    <span className="rt-copy" id={id}>{children}</span>
    <button {...props} type="button" aria-labelledby={id}>
      {className === 'rt-row' ? '原话' : <ChevronRight aria-hidden />}
    </button>
  </span>;
}

function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const el = useRef<HTMLDialogElement>(null);
  const pull = useRef<{ id: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const dialog = el.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog role="dialog" aria-modal="true" ref={el} aria-label={title} onCancel={close} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <section><header
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button')
          || !window.matchMedia('(max-width: 47.9375rem)').matches) return;
        pull.current = { id: event.pointerId, y: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const from = pull.current;
        if (from?.id === event.pointerId && el.current) {
          el.current.style.translate = `0 ${Math.max(0, event.clientY - from.y)}px`;
        }
      }}
      onLostPointerCapture={event => {
        if (pull.current?.id !== event.pointerId) return;
        pull.current = null;
        el.current?.style.removeProperty('translate');
      }}
      onPointerUp={event => {
        const from = pull.current;
        if (from?.id !== event.pointerId) return;
        pull.current = null;
        el.current?.style.removeProperty('translate');
        if (event.clientY - from.y >= 72) close();
      }}
    ><b>{title}</b><button aria-label="关闭" data-close onClick={close}><X /></button></header>
      <div className="rt-body">{children}</div></section>
  </dialog>;
}

function CoeditDetail({ note, project, open }: { note: CoeditNote; project: string; open?: Props['onOriginal'] }) {
  const { message } = note;
  return <div className="rt-coedit">
    <div className="rt-links"><b>{coeditOutcomes[message.outcome]}</b><span>起点 V{message.baseVersion}</span>
      <span>{note.author} · {date(note.at)}</span></div>
    <h3>{message.lead}</h3>
    <div className="rt-text"><ReadableNotes source={note.reason} /></div>
    {note.sources.map((line, i) => line ? <details key={line.id}>
      <summary>原话 {i + 1} · {line.author} · {date(line.at)}</summary>
      <div className="rt-links"><Role who={line.who} />发言时 V{line.version} · {line.title}</div>
      <div className="rt-text"><ReadableNotes source={line.text} /></div>
    </details> : <p key={i}>原话 {i + 1} 无法唯一定位，请查看原讨论。</p>)}
    {message.attachmentIds.length > 0 && <details>
      <summary>查看附图 {note.pictures.length}</summary>
      {note.pictures.map(shot => <a key={shot.id} className="rt-photo" target="_blank" rel="noreferrer" href={designArtifact(project, shot.id)}>
        <img loading="lazy" alt={shot.title} src={designArtifact(project, shot.id)} />{shot.title}</a>)}
      {note.pictures.length < message.attachmentIds.length && <p>部分附图暂不可用，请查看原讨论。</p>}
    </details>}
    {open && <button className="rt-report" onClick={() => open('f:' + note.thread, note.raisedIn)}>打开原讨论<ChevronRight /></button>}
  </div>;
}

function ShotPicker({ value, change, labels }: {
  value: string; change: (key: string) => void; labels: { key: string; name: string; theme: string }[];
}) {
  const select = useRef<HTMLSelectElement>(null);
  const [clipped, setClipped] = useState(false);
  const selected = labels.find(option => option.key === value)!;
  const text = selected.name + ' · ' + selected.theme;
  useLayoutEffect(() => {
    const field = select.current!;
    const context = document.createElement('canvas').getContext('2d');
    if (!context) return;
    const measure = () => {
      if (!field.clientWidth) return;
      const style = getComputedStyle(field);
      context.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      // 自绘箭头已包含在右侧内边距内，只有系统原生箭头需另留宽度。
      const arrow = style.appearance === 'none' ? 0 : parseFloat(style.fontSize) * 1.5;
      setClipped(context.measureText(text).width + padding + arrow > field.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    document.fonts.addEventListener('loadingdone', measure);
    return () => { observer.disconnect(); document.fonts.removeEventListener('loadingdone', measure); };
  }, [text]);
  return <>
    <select ref={select} aria-label="画面和主题" value={value} onChange={e => change(e.target.value)}>
      {labels.map(({ key, name, theme }) => <option key={key} value={key}>
        {clipped ? theme + ' · ' + name : name + ' · ' + theme}
      </option>)}
    </select>
    {clipped && <p aria-live="polite">{selected.name}</p>}
  </>;
}

function TopicLines({ lines, render }: { lines: Line[]; render: (line: Line) => ReactNode }) {
  const [page, setPage] = useState(0);
  const size = 10;
  const start = Math.min(page * size, Math.floor(Math.max(0, lines.length - 1) / size) * size);
  const group = useRef<HTMLDivElement>(null);
  const turn = (delta: number) => {
    setPage(start / size + delta);
    requestAnimationFrame(() => group.current?.querySelector<HTMLButtonElement>('[data-row]')?.focus());
  };
  return <div className="rt-reveal" ref={group}>
    {lines.length > size && <div className="rt-pager">
      <button disabled={!start} onClick={() => turn(-1)}>较新回复</button>
      <small aria-live="polite">{start + 1}–{Math.min(start + size, lines.length)} / {lines.length}</small>
      <button disabled={start + size >= lines.length} onClick={() => turn(1)}>较早回复</button>
    </div>}
    {lines.slice(start, start + size).map(render)}
  </div>;
}

function RoundQuote({ lines, topics, run }: { lines: Line[]; topics: Map<string, Group>; run: DesignRun }) {
  const [selected, setSelected] = useState('');
  const line = lines.find(item => item.id === selected) ?? lines[0];
  if (!line) return <p>这轮已经没有可查看的原话。</p>;
  const role = line.who === '实现' || line.who === '设计' ? line.who + '智能体' : line.who;
  // 同一话题内从新到旧排列。一次仅展开原话前后各一条，避免长线程淹没当前发言。
  const thread = topics.get(line.topic)!.lines;
  const index = thread.indexOf(line);
  const adjacent = (item: Line | undefined, position: string) => {
    if (!item) return null;
    const different = item.fact ? item.fact.round.startsWith('RUN-') && item.fact.round !== run.id
      : mentionedRuns(item.text).some(id => id !== run.id);
    return <section className="rt-item">
      <small>{position}{different && ' · 涉及其他轮次'} · {item.author} · 发言时 V{item.version} · {date(item.at)}</small>
      <div className="rt-text"><ReadableNotes source={item.text} /></div>
    </section>;
  };
  return <>
    <small>验收 V{run.version} · {run.id}</small>
    {lines.length > 1 && <select aria-label="选择原话" value={line.id} onChange={event => setSelected(event.target.value)}>
      {lines.map((item, i) => <option key={item.id} value={item.id}>{i + 1}/{lines.length} · {date(item.at)} · {item.author} · {brief(item.text)}</option>)}
    </select>}
    <div className="rt-links"><Role who={role} />
      <span>{line.author !== role && line.author + ' · '}发言时 V{line.version} · {date(line.at)}</span></div>
    <div className="rt-text"><ReadableNotes source={line.text} /></div>
    {line.fact?.kind === '复验'
      ? <p>本轮独立复验 · {line.fact.matched ? '图证一致' : '重拍不符'}</p>
      : <p>{line.fact ? '本轮回复' : '这条留言提到了本轮编号'}，仅供追溯，不作为复验或签收结论。</p>}
    {thread.length > 1 && <details className="rt-ids" key={line.id}>
      <summary>看前后文</summary>
      {adjacent(thread[index + 1], '上一条')}
      {adjacent(thread[index - 1], '下一条')}
    </details>}
  </>;
}

type Props = {
  renderHeader?: (tools: ReactNode) => ReactNode;
  entry: DesignEntry; version: DesignVersion; requirement?: DesignRequirement;
  onScreen?: (id: string) => void;
  initialProof?: string; onProofVersion?: (run: DesignRun) => void;
  onView?: (view: string) => void; onAccept?: () => void; onOriginal?: (key: string, version: number) => void;
};

export function RecordTimeline({ renderHeader, entry, version, requirement, onView, onAccept, onOriginal, onScreen, initialProof, onProofVersion }: Props) {
  const location = useLocation();
  const [, setParams] = useSearchParams();
  const mobile = useMemo(() => typeof window === 'undefined' ? undefined : window.matchMedia?.('(max-width: 47.9375rem)'), []);
  const [narrowRecord, setNarrowRecord] = useState(mobile?.matches ?? false);
  useLayoutEffect(() => {
    if (!mobile) return;
    const sync = () => setNarrowRecord(mobile.matches);
    mobile.addEventListener('change', sync);
    return () => mobile.removeEventListener('change', sync);
  }, [mobile]);
  const wideMap = useMemo(() => typeof window === 'undefined' ? undefined : window.matchMedia?.('(min-width: 63.8125rem) and (min-height: 41.3125rem)'), []);
  const [sidebar, setSidebar] = useState(wideMap?.matches ?? false);
  useLayoutEffect(() => {
    if (!wideMap) return;
    const sync = () => setSidebar(wideMap.matches);
    wideMap.addEventListener('change', sync);
    return () => wideMap.removeEventListener('change', sync);
  }, [wideMap]);
  const scroll = useRef<HTMLDivElement>(null);
  const [changeLine, setChangeLine] = useState<Line>();
  const bottomJump = useRef<{ index: number; previous: number }>();
  const [active, setActive] = useState(-1);
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(0);
  const [opened, setOpen] = useState<string[]>([]);
  const [panel, setPanel] = useState(initialProof ? '同轮图证' : '');
  const [back, setBack] = useState('');
  const [msg, setMsg] = useState<Line>();
  const [term, setTerm] = useState('');
  const [searchPage, setSearchPage] = useState(0);
  const [branch, setBranch] = useState('');
  const [chosen, setChosen] = useState(initialProof);
  const [quoteFrom, setQuoteFrom] = useState('');
  const [proofOrigin, setProofOrigin] = useState<{ line: Line; version: number }>();
  const factRun = !msg?.traces && msg?.fact && entry.runs.find(r => r.version === msg.version && r.id === msg.fact?.round);
  const [proofKey, setProofKey] = useState('');
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [pic, setPic] = useState(0);
  const { rows, all, coedits } = useMemo(() => recordGroups(entry), [entry]);
  const regions = useMemo(() => coeditsByRegion(coedits, version.version), [coedits, version.version]);
  const firstIndex = expanded ? Math.min(page, pageOf(all.length - 1)) * pageSize : 0;
  const topics = useMemo(() => new Map(rows.map(row => [row.key, row])), [rows]);
  const source = (row: Group) => row.lines.at(-1)!;
  const visible = (row: Group) => row.event || row.decision || opened.includes(row.key);
  const graph = (key = '') => { setBranch(key); setPanel('事件关系'); };
  const runs = entry.runs.filter(r => r.version === version.version).reverse();
  const recent = runs[0];
  const snapshot = recordSnapshot(entry, version.version, recent);
  const archived = recent && snapshot?.runId === recent.id;
  const fromPlan = recent && location.state?.recordPlan === recent.id;
  const run = chosen ? entry.runs.find(r => r.id === chosen && r.version === (proofOrigin?.version ?? version.version)) : recent;
  const proofVersion = entry.versions.find(row => row.version === run?.version) ?? version;
  const plan = useMemo(() => nextStep(entry, version, recent), [entry, version, recent]);
  const deployment = useMemo(() => deploymentFor(entry, version), [entry, version]);
  const current = deployment && (deployment.status !== 'verified' || recent?.id !== deployment.runId) ? undefined : recent;
  const historyOnly = run && (run.version !== version.version || run.id !== current?.id);
  const readingQuote = panel === '复验原话' || panel === '讨论原话';
  const withQuotes = readingQuote || panel === '同轮图证' || panel === 'CDS 判定依据';
  const quotes = useMemo(() => withQuotes && run ? roundQuotes(all, run) : undefined, [all, run, withQuotes]);
  function readQuote(title: string) {
    setQuoteFrom(panel);
    setPanel(title);
  }
  function returnFromQuote() {
    flushSync(() => setPanel(quoteFrom));
    scroll.current?.closest('.rt')?.querySelector<HTMLButtonElement>('[data-quote="' + panel + '"]')?.focus();
  }
  const quoteLinks = quotes && <>
    {quotes.reviews.length > 0 && <button data-quote="复验原话" onClick={() => readQuote('复验原话')}><ScanEye />查看复验原话</button>}
    {quotes.discussion.length > 0 && <button data-quote="讨论原话" onClick={() => readQuote('讨论原话')}><MessagesSquare />查看讨论原话</button>}
  </>;
  const counts = roundFacts(version, current);
  const deploymentLink = deployment && <button className="rt-deploy" data-deployment title="查看部署与证据" onClick={() => setPanel('部署与证据')}>
    <GitBranch /><span><b>{deployment.label}</b>{deployment.summary && <span>{deployment.summary}</span>}</span><small>明细</small><ChevronRight />
  </button>;
  const basis = roundFacts(proofVersion, run);
  const shots = Object.entries(run?.visual ?? {}).filter(([key, row]) =>
    (row?.imageId || row?.referenceImageId) && (!snapshot || (run?.id === snapshot.runId && snapshot.pairs.includes(key))));
  const pair = shots.find(([key]) => key === proofKey) ?? shots.find(([key]) =>
    run?.programEvidence?.[key as keyof NonNullable<DesignRun['programEvidence']>]?.review?.matched === false) ?? shots[0];
  const sources = [pair?.[1]?.referenceImageId, pair?.[1]?.imageId].map(id => id && designArtifact(entry.projectId, id));
  const latest = all.find(line => line.fact && line.version === version.version && line.action !== '回复');
  const summary = version.note?.trim() || version.highlights?.why;
  const proposalChange = all.find(line => line.version === version.version && line.fact?.kind === '提议' && line.fact.change);
  const decision = proposalChange?.fact?.change;
  const selectedReview = pair && run?.programEvidence?.[pair[0] as keyof NonNullable<DesignRun['programEvidence']>]?.review;
  const proposals = all.filter(line => line.action === '提议').length;
  const results = all.filter(line => [line.text, line.author, roleName(line.who), 'V' + line.version, line.title, line.action, line.topic,
    ...line.traces?.flatMap(({ trace }) => {
      const progress = activeProgress(trace);
      return [trace.owner, trace.result, progress?.reason, progress && progressNames[progress.stage], ...trace.items.map(item => item.id)];
    }) ?? []]
    .join(' ').toLowerCase().includes(term.trim().toLowerCase()));
  const searchStart = Math.min(searchPage, pageOf(results.length - 1)) * pageSize;
  const searchEnd = Math.min(searchStart + pageSize, results.length);
  const turnSearchPage = (button: HTMLButtonElement, direction: -1 | 1) => {
    const dialog = button.closest('dialog');
    setSearchPage(pageOf(searchStart) + direction);
    requestAnimationFrame(() => {
      if (!dialog?.open) return;
      dialog.scrollTop = 0;
      dialog.querySelector<HTMLButtonElement>('[data-row]')?.focus({ preventScroll: true });
    });
  };
  const node = (n: number) => scroll.current?.querySelector<HTMLElement>('[data-node="' + n + '"]');
  function go(n: number, instant = false) {
    const switchPage = expanded && pageOf(n) !== pageOf(firstIndex);
    if (switchPage || (!instant && panel)) {
      flushSync(() => {
        if (!instant) setPanel('');
        if (switchPage) setPage(pageOf(n));
      });
      if (switchPage) instant = true;
    }
    const box = scroll.current, target = node(n);
    if (!box || !target) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'reduced';
    const planOffset = parseFloat(getComputedStyle(box).getPropertyValue('--rt-plan-offset')) || 42;
    const top = box.scrollTop + target.getBoundingClientRect().top - box.getBoundingClientRect().top - (n === -1 ? planOffset : 4);
    const limit = box.scrollHeight - box.clientHeight;
    // 页尾可能有多个节点无法滚到顶部。保留选中项直至离开页尾，避免末帧取整或布局变化误选上一条。
    bottomJump.current = top > limit
      ? { index: n, previous: box.scrollTop } : undefined;
    box.scrollTo({ top, behavior: instant || reduce ? 'instant' : 'smooth' });
    setActive(n);
  }
  // 跨页打开图证时，浏览器记住的原按钮已卸载。等整组弹窗退出后只还原一次焦点。
  const restorePlanFocus = useRef(Boolean(fromPlan));
  useLayoutEffect(() => {
    go(fromPlan ? -2 : -1, true);
  }, []);
  useLayoutEffect(() => {
    if (panel) return;
    // 只在退出整组图证对话框后消费深链。保留记录版次与计划位置，刷新不再重开刚关闭的图证。
    if (initialProof) {
      setParams(current => {
        const next = new URLSearchParams(current);
        next.delete('recordProof');
        return next;
      }, { replace: true, state: location.state, preventScrollReset: true });
    }
    if (!restorePlanFocus.current) return;
    restorePlanFocus.current = false;
    scroll.current?.querySelector<HTMLButtonElement>('[data-accept-link]')?.focus({ preventScroll: true });
  }, [panel, initialProof, location.state, setParams]);
  function locate() {
    const box = scroll.current!;
    const jump = bottomJump.current;
    if (jump && (box.scrollTop >= jump.previous || box.scrollHeight - box.clientHeight - box.scrollTop <= 1)) {
      jump.previous = box.scrollTop;
      setActive(jump.index);
      return;
    }
    bottomJump.current = undefined;
    let current = -2;
    const top = box.getBoundingClientRect().top;
    for (const item of box.querySelectorAll<HTMLElement>('[data-node]')) {
      if (item.getBoundingClientRect().top > top + 100) break;
      current = Number(item.dataset.node);
    }
    setActive(current);
  }
  function change(index?: number) {
    bottomJump.current = undefined;
    const from = index ?? active;
    const before = node(from)?.getBoundingClientRect().top;
    // 切换密度后，同一发言的时间序号和话题序号可能不同。
    const line = timeline[from];
    const to = index !== undefined || !line ? from : expanded
      ? rows.findIndex(row => row.key === line.topic) : all.indexOf(line);
    flushSync(() => {
      if (index === undefined) {
        setPage(pageOf(to));
        setExpanded(!expanded);
        setOpen(expanded && line && !rows[to].event && !rows[to].decision ? [line.topic] : []);
        setActive(to);
      } else {
        const key = rows[index].key;
        setOpen(ids => ids.includes(key) ? ids.filter(id => id !== key) : [...ids, key]);
      }
    });
    const anchor = node(to), box = scroll.current;
    if (!anchor || !box || before === undefined) return;
    if (index === undefined && before < box.getBoundingClientRect().top - 100) go(to, true);
    else {
      const top = box.scrollTop + anchor.getBoundingClientRect().top - before;
      if (index === undefined && top > box.scrollHeight - box.clientHeight) go(to, true);
      else box.scrollTop = top;
    }
  }
  function locateLine(line: Line) {
    const row = topics.get(line.topic);
    if (!row) return;
    const separate = expanded || row.lines.length > 1;
    const index = separate ? all.indexOf(line) : rows.indexOf(row);
    if (index < 0) return;
    flushSync(() => {
      setPanel('');
      setPage(pageOf(index));
      setExpanded(separate);
      if (!separate) setOpen(ids => [...ids, line.topic]);
    });
    go(index);
  }
  function show(line: Line) { if (panel !== '记录原文') setBack(panel); setMsg(line); setPanel('记录原文'); }
  function openRun(row: DesignRun | undefined, name: string, origin?: Line, key = '') {
    setProofOrigin(origin && row ? { line: origin, version: row.version } : undefined);
    setUnavailable([]); setChosen(row?.id); setProofKey(key); setPanel(name);
  }
  function showProof(row: DesignRun, key?: string) {
    // 从验收项查看旧版时也保留所选画面和返回原话的入口。
    if (msg?.traces || row.version === version.version) openRun(row, '同轮图证', msg, key);
    else onProofVersion?.(row);
  }
  // 回复会改变列表顺序，但不会改变原计划被修订的时间。
  // 与 CDS 一致，调整只补充细节，不会终止原提议，也不能覆盖已经生效的替换或作废。
  const retires = (type?: string) => type === '替换' || type === '删除' || type === '作废';
  const revisions = new Map<string, Group>();
  for (const row of rows) {
    const start = row.event?.start;
    if (!start?.change) continue;
    const previous = revisions.get(start.change.from)?.event?.start;
    if (previous) {
      const wasFinal = retires(previous.change?.type), isFinal = retires(start.change.type);
      if (wasFinal && !isFinal) continue;
      if (wasFinal === isFinal && Date.parse(previous.at) >= Date.parse(start.at)) continue;
    }
    revisions.set(start.change.from, row);
  }
  const heading = (key: string, title: string) => {
    const change = revisions.get(key)?.event?.start.change;
    return (change ? '已被' + (change.type ?? '调整') + ' · ' : '') + plain(title);
  };
  // 回复保留原话题。是否变更方案只看正式提议，不从发言内容或验收状态推断。
  const lateNote = (line: Line) => {
    const revision = revisions.get(line.topic)?.event?.start;
    if (line.fact?.kind !== '回复' || !revision || Date.parse(line.at) <= Date.parse(revision.at)) return '';
    const start = topics.get(line.topic)?.event?.start;
    return start ? date(start.at) + ' 原提议已' + (revision.change?.type ?? '调整') : '';
  };
  const inEffect = (proposal?: Line) => proposal?.fact?.change?.type === '替换' &&
    proposal.version === version.version && !retires(revisions.get(proposal.topic)?.event?.start.change?.type) && !proposal.fact.trace?.retired &&
    revisions.get(proposal.fact.change.from)?.event?.start.id === proposal.id;
  // A later adjustment to an older topic does not select that topic again.
  const replacement = all.find(line => line.fact?.kind === '提议' && inEffect(line));
  const original = replacement?.fact?.change;
  const selectedFor = (line: Line) => {
    if (!lateNote(line) || line.version !== version.version) return;
    const row = revisions.get(line.topic);
    const chosen = row && source(row);
    if (inEffect(chosen)) return chosen;
  };
  const followup = replacement && all.find(line => line.topic === original?.from && selectedFor(line)?.id === replacement.id);
  const replyOrigin = followup && topics.get(followup.topic)?.event?.start;
  const tracked = all.find(line => line.version === version.version && line.fact && line.traces?.some(link => activeProgress(link.trace)));
  const continuity = (line: Line) => {
    const chosen = selectedFor(line);
    return chosen && <div className="rt-continuity"><b>方案不变</b><span>{brief(chosen.text)}</span></div>;
  };
  const crossVersion = (line: Line) => line.raisedIn !== undefined && line.raisedIn !== line.version;
  const progress = (line: Line) => {
    if (lateNote(line)) return brief(line.text);
    if (!crossVersion(line)) return heading(line.topic, line.title);
    const first = line.text.trim().split(/[。！？\n]/, 1)[0].replace(/^#+\s*/, '').replace(/[`*]/g, '').trim();
    const versionTag = 'V' + line.version;
    const text = first.startsWith(versionTag + ' ') ? first.slice(versionTag.length).trim() : first;
    const words = Array.from(text || line.action);
    return versionTag + ' · ' + words.slice(0, 52).join('') + (words.length > 52 ? '…' : '');
  };
  const traceButton = (line: Line) => line.traces && <button className="rt-trace-link" onClick={() => show(line)}>
    <ShieldCheck /><span><TraceSummary line={line} /></span><ChevronRight />
  </button>;
  const lineButton = (line: Line) => <RecordExcerpt narrowRecord={narrowRecord} className="rt-row" key={line.id} data-row={line.at} data-index={line.index} onClick={() => show(line)}>
    <Role who={line.who} /><span>{line.fact?.change && <b>{line.fact.change.type ?? '调整'}原计划 · </b>}{line.fact?.kind === '提议' ? heading(line.topic, brief(line.text)) : brief(line.text)}<TraceSummary line={line} /></span><small>{lateNote(line) && <>{lateNote(line)} · </>}V{line.version} · {date(line.at)}</small><ChevronRight /></RecordExcerpt>;
  const timeline = expanded ? all : rows.map(row =>
    !opened.includes(row.key) && !crossVersion(row.lines[0]) && row.decision ? row.decision : row.lines[0]);
  const titleFor = (line: Line) => expanded && !lateNote(line) && !crossVersion(line) && line !== source(topics.get(line.topic)!)
    ? roleName(line.who) + ' · ' + line.action + ' · ' + brief(line.text) : progress(line);
  const navLabels = timeline.map(line => {
    const raw = titleFor(line);
    if (expanded) return raw;
    const cleaned = cleanPlainHeadline(raw);
    return cleaned.metaTags.length > 0 ? cleaned.headline : raw;
  });
  const prefixes = new Map<string, number>();
  for (const text of navLabels) {
    const prefix = text.slice(0, 24);
    prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
  }
  const branchSummary = (row: Group) => {
    const replies = row.lines.filter(line => line.fact?.kind === '回复').length;
    return row.event!.next.length + ' 条后续提议' + (replies ? ' · ' + replies + ' 条回复' : '');
  };
  const originTime = (row: Group) => row.event && row.event.start.id !== row.lines[0].id ? date(row.event.start.at) : '';
  const jumps = ['后续计划', '现在', ...navLabels].map((name, j) => {
    const index = j - 2, line = timeline[index], row = rows[index];
    if (!expanded && row && !visible(row)) return null;
    const origin = !expanded && row && originTime(row);
    const label = name.length > 24 && prefixes.get(name.slice(0, 24)) === 1 ? name.slice(0, 24) + '…' : name;
    return <div key={j} className={origin ? 'rt-nav-group' : undefined}>
      <button onClick={() => go(index)} aria-current={active === index} data-jump={index}><i />
        {narrowRecord ? <span title={name.length > 24 ? name : undefined}>{label}</span> : label}
        {line && <small>{expanded ? date(line.at) : date(line.at).slice(0, 5)}</small>}</button>
      {origin && <button className="rt-origin" onClick={() => show(source(row))}>查看 {origin} 原提议</button>}
    </div>;
  }).filter(Boolean);
  // 时间导航保留邻近节点，完整索引在对话框中按原始位置跳转。
  const compact = jumps.length > 9;
  const center = jumps.findIndex(item => item?.key === String(active + 2));
  const offset = Math.max(0, Math.min(center - 1, jumps.length - 4));
  const graphButton = <button className="rt-net" onClick={() => graph()}><Network />查看事件关系<ChevronRight /></button>;
  const pager = expanded && all.length > pageSize && <div className="rt-pager">
    <button disabled={!firstIndex} onClick={() => go(firstIndex - pageSize)}>较新记录</button>
    <small>{firstIndex + 1}–{Math.min(all.length, firstIndex + pageSize)} / {all.length}</small>
    <button disabled={firstIndex + pageSize >= all.length} onClick={() => go(firstIndex + pageSize)}>较早记录</button>
  </div>;
  const relation = (id: string) => {
    const row = topics.get(id);
    return row ? lineButton(source(row)) : <span key={id}>原事件不可用</span>;
  };
  const byStart = (a: string, b: string) => (topics.get(a)?.event?.start.at ?? '').localeCompare(topics.get(b)?.event?.start.at ?? '');
  const links = rows.filter(row => row.event?.start.parents.length || row.event?.next.length)
    .sort((a, b) => Number(b.key === branch) - Number(a.key === branch) || b.event!.next.length - a.event!.next.length || byStart(a.key, b.key));
  const fork = links.find(row => row.event!.next.length > 1);
  const planTitle = requirement ? requirement.title : '目标与计划';
  const showChange = (row: Group) => { setChangeLine(source(row)); setPanel('计划变更'); };
  const previousRule = decision && topics.get(decision.from);
  const reviewNote = previousRule && source(previousRule).cited;
  const label = (key: string) => {
    const [id, slot] = key.split('/');
    return { key, name: proofVersion.screens.find(screen => screen.id === id)?.name ?? id, theme: slotNames[slot] ?? slot };
  };
  const views = onView && <>
      <button data-log="versions" aria-label="按版本" title="按版本" onClick={() => onView('versions')}><History /><span>按版本</span></button>
      <button data-log="delivery" aria-label="反馈和资料" title="反馈和资料" onClick={() => onView('delivery')}><MessagesSquare /><span>反馈和资料</span></button>
    </>;
  const locateTools = <>
    <button data-time-index={!sidebar || undefined} className="rt-mobile" aria-label="时间导航" title="时间导航" onClick={() => setPanel('时间导航')}><MapIcon /><span>时间导航</span></button>
    <button data-home aria-label="回到现在" title="回到现在" onClick={() => go(-1)}><Target /><span>回到现在</span></button>
  </>;
  const tools = <>
    <button data-search aria-label="搜索原话" title="搜索原话" onClick={() => setPanel('搜索原话')}><Search /></button>
    {!narrowRecord && views}
    <div className="rt-switch">
      <button data-key aria-label="关键决策" aria-pressed={!expanded} onClick={() => expanded ? change() : setOpen([])}>
        <Diamond />{narrowRecord ? '关键' : '关键决策'}</button>
      <button data-all aria-label="全部记录" aria-pressed={expanded} onClick={() => !expanded && change()}>
        <List />{narrowRecord ? '全部' : <>全部记录 <small>{all.length}</small></>}</button>
    </div>
    {narrowRecord ? <button data-record-menu aria-label="更多记录工具" aria-haspopup="dialog" onClick={() => setPanel('记录工具')}>
      <SlidersHorizontal /></button> : locateTools}
  </>;
  return <>
    {renderHeader?.(<div className="rt-tools" role="group" aria-label="记录工具">{tools}</div>)}
    <div className="rt">
    {!renderHeader && <header className="rt-top"><strong>记录</strong><small>V{version.version}</small>{tools}</header>}
    <div className="rt-scroll" ref={scroll} onScroll={locate} data-view={expanded ? 'all' : 'key'}>
      <div className="rt-future"><div className="rt-wrap"><article data-node="-2"><i><Clock3 /></i>
        <h2><span className="rt-plan-roles"><small>后续计划</small> <Role who={plan.first} /></span>{plan.action}</h2>
        <p><Role who={plan.next} /> {plan.after}。</p>
        {deploymentLink}
        {deployment && <p>{deployment.detail}</p>}
        {current && (counts.invalid || current.scope === 'changed') && <p>
          {counts.invalid ? '重开后先核对实际检查范围。' : '本轮机器只查有变化的检查项。'}机器检查范围不影响独立复验范围。
        </p>}
        <div className="rt-links"><button data-plan onClick={() => setPanel('目标与计划')}><BookOpen />{planTitle}<ChevronRight /></button>
          {latest?.cited && <button data-duties onClick={() => show(latest.cited!)}>分工与原话<ChevronRight /></button>}
          {onAccept && <button data-accept-link onClick={onAccept}>前往验收<ChevronRight /></button>}</div>
      </article><button className="rt-line" data-future onClick={() => go(active === -2 ? -1 : -2)}>
        {active === -2 ? <><ChevronDown />回到现在</> : <><ArrowUp /><span className="rt-desktop">向上看计划</span><span className="rt-mobile">下拉看计划</span></>}</button></div></div>
      <div className="rt-wrap"><article data-node="-1"><i className="rt-now" /><time>现在</time>
        <div className="rt-links"><strong><Target />V{version.version} · {archived ? '历史快照' : '整体进度'}{current && (current.signed ? ' · 已签收' : ' · 未签收')}</strong>
          {(recent || onAccept) && <button data-basis onClick={() => openRun(recent, 'CDS 判定依据')}><ShieldCheck />{recent && !current ? '查看上轮判定' : 'CDS 判定依据'}<ChevronRight /></button>}</div>
        <h1>{plan.headline}</h1>
        {expanded && all.length ? <button className="rt-next-link" data-next onClick={() => go(-2)}>
          <Role who={plan.first} />{plan.action}<ChevronRight />
        </button> : <>
          {deploymentLink}
          {plan.reason !== deployment?.detail && <p className="rt-explanation">{plan.reason}</p>}
          {replacement && original && <div className="rt-decision">
            <button className="rt-diff rt-compare" onClick={() => showChange(topics.get(replacement.topic)!)}>
              <span><small>原方案</small>{brief(original.before)}</span>
              <b><small>选定方案</small>{brief(replacement.text)}</b>
              <span className="rt-reason"><small>调整原因</small>{original.reason}</span>
              <em>{date(replacement.at).slice(0, 5)} 查看变更<ChevronRight /></em>
            </button>
            {followup && <button className="rt-followup" onClick={() => show(followup)}>
              <span><small>{date(followup.at).slice(0, 5)}<Role who={followup.who} />补充</small>
                <small className="rt-replied"><CornerUpLeft />回复 {replyOrigin && date(replyOrigin.at).slice(0, 5)} 原提议 · 方案不变</small>
                <strong>{brief(followup.text)}</strong><TraceSummary line={followup} explain /></span><ChevronRight />
            </button>}
          </div>}
          {tracked && tracked !== followup && <button className="rt-tracked" onClick={() => show(tracked)}>
            <span><small>{date(tracked.at).slice(0, 5)}<Role who={tracked.who} />{tracked.action}</small>
              {tracked !== replacement && <strong>{brief(tracked.text)}</strong>}
              <TraceSummary line={tracked} explain /></span><ChevronRight />
          </button>}
          {proposalChange && decision && decision !== original && (followup || !recent || counts.failed > 0) &&
            <button data-reason className="rt-reason-link" onClick={() => showChange(topics.get(proposalChange.topic)!)}>
              <span><b>调整原因</b>　{decision.reason}</span><ChevronRight />
            </button>}
          {!followup && summary && <p><b>{version.note?.trim() ? '本版改动' : '改动原因'}　</b>{summary}</p>}
          {current && !deployment && <div className="rt-counts">画面复验<span>{counts.reviewed} 组一致</span>{counts.failed > 0 && <strong>{counts.failed} 组重拍不符</strong>}
            {counts.missing > 0 && <span>{counts.missing} 组待复验</span>}</div>}
          {latest && latest !== replacement && latest !== tracked && <RecordExcerpt narrowRecord={narrowRecord} className="rt-report" onClick={() => show(latest)}><Role who={latest.who} />{brief(latest.text)}<small>{date(latest.at)}</small><ChevronRight /></RecordExcerpt>}
          <div className="rt-next">
            <button data-next onClick={() => go(-2)}><b>查看<span>下一步</span></b></button>
            <span><Role who={plan.first} /><small>{plan.action}</small></span><ArrowRight />
            <span><Role who={plan.next} /><small>{plan.after}</small></span><ChevronRight /></div>
          {followup && summary && <p><b>{version.note?.trim() ? '本版改动' : '改动原因'}　</b>{summary}</p>}
          {proposals > 0 && <small>{all.length - proposals} 条发言 · {proposals} 条提议</small>}
        </>}
        <div className="rt-links">
          {(recent || onAccept) && <><button data-proof onClick={() => openRun(recent, '同轮图证')}><Images />{recent && !current ? '上轮设计图与实拍' : '设计图与实拍'}</button>
          <button onClick={() => setPanel('验收历程')}><Layers />{runs.length} 轮验收</button></>}
          {regions.size > 0 && <button data-coedits onClick={() => setPanel('同页改动')}><GitBranch />同页改动 {regions.size} 处</button>}
          {archived && reviewNote && <button data-review-note onClick={() => show(reviewNote)}><ScanEye />复验原话</button>}
          <button data-graph onClick={() => graph()}><Network />事件关系</button>
          <button data-proposal onClick={() => setPanel('目标与计划')}><BookOpen />{requirement ? '工程提案' : '目标与计划'}</button>
          <button data-archive onClick={() => setPanel('设计延续档案')}><Archive />设计延续档案</button>
        </div>
      </article>
      {pager}
      {(expanded ? timeline.slice(firstIndex, firstIndex + pageSize) : timeline).map((line, offset) => {
        const i = firstIndex + offset;
        const row = topics.get(line.topic)!;
        if (!expanded && !visible(row)) return null;
        const open = opened.includes(row.key), event = row.event;
        const revision = revisions.get(row.key);
        const cross = crossVersion(row.lines[0]);
        const supplement = lateNote(line);
        const first = source(row);
        if (expanded) return <article key={line.id} data-node={i} data-current={active === i || undefined}>
          <i>{line === first ? <GitFork /> : <MessagesSquare />}</i>
          <time>{date(line.at).slice(0, 5)}<br />{date(line.at).slice(-5)}</time>
          <small>V{line.version} · {line.author} · {line.action}　<span className="rt-mobile">{date(line.at)}</span></small>
          <h2><RecordExcerpt narrowRecord={narrowRecord} onClick={() => show(line)}>{titleFor(line)}</RecordExcerpt></h2>
          {supplement && continuity(line)}
          {traceButton(line)}
          {line !== first && <RecordExcerpt narrowRecord={narrowRecord} className="rt-report" onClick={() => locateLine(first)}>
            <span>关联 {date(first.at)} {event ? '原提议' : '原讨论'} · {supplement ? heading(row.key, row.title) : plain(row.title)}</span><ChevronRight /></RecordExcerpt>}
          {line.fact?.change && <RecordExcerpt narrowRecord={narrowRecord} className="rt-diff" onClick={() => showChange(row)}>查看计划变更<ChevronRight /></RecordExcerpt>}
          <div className="rt-links"><Role who={line.who} />
            <button data-row={line.at} data-index={line.index} onClick={() => show(line)}>查看原文<ChevronRight /></button>
            {event && line === first && !!event.next.length &&
              <button data-fork onClick={() => graph(row.key)}><GitFork />{branchSummary(row)}</button>}
          </div>
        </article>;
        const rawHeading = progress(line);
        const cleanedHeading = cleanPlainHeadline(rawHeading);
        const hasNoiseTags = cleanedHeading.metaTags.length > 0;
        const displayHeading = hasNoiseTags ? cleanedHeading.headline : rawHeading;
        return <article key={row.key} data-node={i} data-key-card="1"><i>{event ? <GitFork /> : <MessagesSquare />}</i>
          <time>{date(line.at).slice(0, 5)}<br />{date(line.at).slice(-5)}</time>
          <small>{supplement ? <><Role who={line.who} /> 补充 · V{line.version}</> : cross ? '原讨论始于 V' + line.raisedIn : 'V' + line.version + ' · ' + (event ? '提议 · ' + event.start.goal : '原始讨论')}　<span className="rt-mobile">{date(line.at)}</span></small>
          <h2><RecordExcerpt narrowRecord={narrowRecord} aria-expanded={open} onClick={() => change(i)}>{displayHeading}</RecordExcerpt></h2>
          {hasNoiseTags && (
            <div className="rt-eng-tags" aria-label="关联工程标记">
              {cleanedHeading.versionTag && <span className="rt-eng-tag">{cleanedHeading.versionTag}</span>}
              {cleanedHeading.metaTags.map(tag => <span className="rt-eng-tag" key={tag}>{tag}</span>)}
            </div>
          )}
          {supplement && continuity(line)}
          {(supplement || cross || line === first) && traceButton(line)}
          {supplement && <RecordExcerpt narrowRecord={narrowRecord} className="rt-report" onClick={() => show(first)}>
            <span>{first.who}原提议 · {date(first.at)} · {heading(row.key, row.title)}</span><ChevronRight /></RecordExcerpt>}
          {revision && <RecordExcerpt narrowRecord={narrowRecord} className="rt-diff" onClick={() => showChange(revision)}>
            <span><b>{supplement ? date(revision.event!.start.at) + ' · ' : '后续'}{revision.event!.start.change!.type ?? '调整'}</b>　{supplement && selectedFor(line) ? '查看变更' : revision.title}</span><ChevronRight /></RecordExcerpt>}
          {!supplement && !cross && line.text !== row.title && <RecordExcerpt narrowRecord={narrowRecord} className="rt-report" onClick={() => show(line)}>{brief(line.text)}<ChevronRight /></RecordExcerpt>}
          {!supplement && !cross && line !== first && traceButton(line)}
          {cross && <RecordExcerpt narrowRecord={narrowRecord} className="rt-report" onClick={() => show(source(row))}>查看原话 · {row.title}<ChevronRight /></RecordExcerpt>}
          {event?.start.change && <RecordExcerpt narrowRecord={narrowRecord} data-diff className="rt-diff" onClick={() => showChange(row)}>
            <span>原方案　{brief(event.start.change.before)}</span><ArrowRight /><b>{event.start.change.type ?? '调整'}后　{brief(event.start.lead)}</b><ChevronRight /></RecordExcerpt>}
          {!!event?.next.length && <RecordExcerpt narrowRecord={narrowRecord} data-fork className="rt-fork" onClick={() => graph(row.key)}><GitFork />
            <span>{originTime(row) && <><time>{originTime(row)}</time> 原提议的 </>}{branchSummary(row)}</span></RecordExcerpt>}
          <div className="rt-links">{!supplement && [...new Set(row.lines.map(item => item.who))].map(who => <Role key={who} who={who} />)}
            <button data-expand={i} aria-expanded={open} onClick={() => change(i)}>{open ? '收起 ' : ''}{event && row.lines.length > 1 && row.lines.slice(0, -1).every(item => item.action === '回复')
              ? '提议与回复 · ' + row.lines.length + ' 条' : row.lines.length + ' 条记录'}<ChevronDown /></button>
            {cross || supplement ? <button onClick={() => show(line)}>查看{supplement ? '补充' : line.action}原文<ChevronRight /></button>
              : <button onClick={() => show(source(row))}>查看原话<ChevronRight /></button>}</div>
          {open && <TopicLines lines={row.lines} render={lineButton} />}</article>;
      })}
      {!expanded && rows.some(row => !visible(row)) && <button className="rt-report" onClick={() => change()}>查看全部讨论和回复<ChevronRight /></button>}
      {pager}
      <footer>{all.length ? (expanded ? '' : '当前 ' + rows.filter(visible).length + ' 组 · ') + '共 ' + all.length + ' 条记录，历史验收结果按原轮次保留。' : '还没有讨论，可在反馈和资料中提出问题。'}</footer>
      </div>
    </div>
    <aside><h3><MapIcon />时间导航</h3>
      {compact ? <>{jumps.slice(offset, offset + 4)}
        <button data-time-index={sidebar || undefined} className="rt-open-map" onClick={() => setPanel('时间导航')}>全部时间节点 · {jumps.length}<ChevronRight /></button>
      </> : jumps}
      {graphButton}
    </aside>
    {panel && <Modal key={panel} title={panel} close={() => setPanel('')}>
      {panel === '设计延续档案' && <DesignArchive entry={entry} version={version} onOriginal={onOriginal} onScreen={onScreen}
        materials={onView && (() => { setPanel(''); onView('delivery'); })} coedits={() => setPanel('同页改动')}
        evidence={current && (() => openRun(current, '同轮图证'))} />}
      {panel === '记录工具' && <nav className="rt-actions" aria-label="记录工具">
        {views}
        {locateTools}
      </nav>}
      {panel === '时间导航' && <nav>{expanded ? jumps : <>
        {jumps.slice(0, 2)}
        <h3>提议与变更</h3>{jumps.filter(link => link && rows[Number(link.key) - 2]?.event)}
        <h3>原始讨论</h3>{jumps.filter(link => link && rows[Number(link.key) - 2] && !rows[Number(link.key) - 2].event)}
      </>}{graphButton}</nav>}
      {panel === '同页改动' && <>
        <small>V{version.version} · 按画面和区域查看各方改动，正式结论见验收。</small>
        {[...regions].map(([key, notes]) => {
          const { screenId, region } = notes[0].message;
          const screen = version.screens.find(item => item.id === screenId);
          return <section key={key} className="rt-coedit-group">
            <h2>{screen?.name ?? screenId} · {region}</h2>
            <CoeditDetail note={notes[0]} project={entry.projectId} open={onOriginal} />
            {notes.length > 1 && <details><summary>此前记录 {notes.length - 1}</summary>
              {notes.slice(1).map((note, index) => <CoeditDetail key={index} note={note} project={entry.projectId} open={onOriginal} />)}
            </details>}
          </section>;
        })}
      </>}
      {panel === '搜索原话' && <><input autoFocus type="search" aria-label="关键词" placeholder="搜索各版本的原话或角色" value={term}
        onChange={e => { setTerm(e.currentTarget.value); setSearchPage(0); }} />
        {results.slice(searchStart, searchEnd).map(lineButton)}
        {results.length > pageSize && <nav className="rt-pager" aria-label="搜索结果分页">
          <button disabled={searchStart === 0} onClick={e => turnSearchPage(e.currentTarget, -1)}>上一页</button>
          <small aria-live="polite">{searchStart + 1}–{searchEnd} / {results.length}</small>
          <button disabled={searchEnd === results.length} onClick={e => turnSearchPage(e.currentTarget, 1)}>下一页</button>
        </nav>}
        {!results.length && <p>没有找到匹配的记录。请换一个词。</p>}</>}
      {panel === '记录原文' && msg && <>
        <div className="rt-links"><Role who={msg.who} />{msg.author !== msg.who && msg.author + ' · '}V{msg.version} · {date(msg.at)} · {msg.action}</div>
        {!crossVersion(msg) && !lateNote(msg) && progress(msg) !== msg.text && <h3>{progress(msg)}</h3>}
        {lateNote(msg) && <><small>{lateNote(msg)}</small>{continuity(msg)}</>}
        {progress(msg) === msg.text && plain(msg.text) === msg.text ? <h3>{msg.text}</h3>
          : <div className="rt-text"><ReadableNotes source={msg.text} /></div>}
        {msg.raisedIn && msg.raisedIn !== msg.version && <p>V{msg.raisedIn} 原讨论 · {msg.title}</p>}
        {msg.traces?.map(link => <TraceDetail key={link.fact.id} link={link} entry={entry} open={onProofVersion && showProof} />)}
        {!msg.traces && (msg.original || msg.action === '回复' || msg.action === '提议') && <p>这条发言尚无明确关联的验收项。</p>}
        {msg.cited && <><h3>所引原话</h3>{lineButton(msg.cited)}</>}
        {msg.fact && <>
          {msg.fact.path && <p>查找路径　{msg.fact.path}</p>}
          {msg.fact.misses && <p>{msg.fact.misses.length ? '未说明　' + msg.fact.misses.join('、') : '五项接手要求均已核对'}</p>}
          <details key={msg.id} className="rt-ids"><summary>查看关联编号</summary>
            <p>目标　{msg.fact.goal}</p><p>里程碑　{msg.fact.milestone}</p><p>轮次　{msg.fact.round}</p>
            {msg.fact.refs.length > 0 && <p>引用　{msg.fact.refs.join('、')}</p>}
          </details></>}
        <div className="rt-links">{back && <button data-back-panel onClick={() => setPanel(back)}><CornerUpLeft />返回{back}</button>}
          {msg.original && onOriginal && <button onClick={() => onOriginal(msg.original!, msg.raisedIn ?? msg.version)}>打开原讨论<ChevronRight /></button>}
          {msg.fact && <button onClick={() => locateLine(msg)}>定位到该事件<ChevronRight /></button>}
          {factRun && onProofVersion && <button onClick={() => showProof(factRun)}>查看同轮图证</button>}</div></>}
      {panel === '部署与证据' && deployment && <>
        <small>V{version.version} · {version.title}</small>
        <h2>{deployment.label}</h2>
        <p>{deployment.detail}</p>
        {deployment.previous && deployment.status !== 'verified' &&
          <p>原验收提交　{deployment.previous.commit.slice(0, 10)} · 仅保留为历史记录</p>}
        <div className="rt-flow"><Role who={plan.first} />{plan.action}</div>
        {deployment.status === 'verified' && <p>{deployment.scope.length
          ? '本次部署已有实现证据的要求　' + deployment.scope.map(item => item.id).join('、')
          : '尚无通过检查的实现证据，无法确认这些功能是否已交付。'}</p>}
        <h3>本版验收要求</h3>
        {deployment.items.length === 0 && <p>本版没有适用的验收项。</p>}
        {deployment.items.map(item => <section className="rt-item" key={item.id}>
          <div className="rt-flow"><b>{item.id}</b>{deployment.status === 'changed' ? '待重新取证'
            : deployment.previous && deployment.status === 'unverified' ? '待核实部署'
            : item.progress && <ProgressLabel progress={item.progress} />}</div>
          <p>{item.rule}</p>
          {item.slots.map(cell => <div className="rt-cell" key={cell.slot}>
            <span>{slotNames[cell.slot] ?? cell.slot}</span>
            <span>{deployment.previous && deployment.status === 'unverified' ? '暂不能核对证据' : cell.status}</span>
          </div>)}
          {item.progress && item.progress.stage !== 'requested' && <small>{item.progress.reason}</small>}
        </section>)}
        {deployment.status === 'verified' && deployment.previous && <div className="rt-links">
          <button onClick={() => openRun(recent, 'CDS 判定依据')}><ShieldCheck />查看本轮判定依据<ChevronRight /></button>
        </div>}
      </>}
      {historyOnly && withQuotes &&
        <p className="rt-warning">历史验收 · 以下结果仅供追溯，不计入当前部署。</p>}
      {readingQuote && <>
        {quotes && run ? <RoundQuote lines={panel === '复验原话' ? quotes.reviews : quotes.discussion} topics={topics} run={run} />
          : <p>未找到原验收运行，请返回核对轮次。</p>}
        <div className="rt-links"><button onClick={returnFromQuote}><CornerUpLeft />
          {quoteFrom === '同轮图证' ? '返回同轮图证' : '返回判定依据'}</button></div>
      </>}
      {panel === 'CDS 判定依据' && <><h2>{basis.result} · {run?.signed ? '已签收' : '未签收'}</h2>
        <p>{proofVersion.framework} {proofVersion.frameworkVersion && '第 ' + proofVersion.frameworkVersion + ' 版'}</p>
        {run && <><p>{run.id} · 构建 {run.commit}</p><h3>逐项判定与独立复验</h3>
          <p>{historyOnly ? '原轮' : '本轮'}已记录 {new Set(run.cells.map(cell => cell.itemId)).size} 个验收项的 {run.cells.length} 条分端检查，其中 {basis.passed} 条通过。</p>
          {missingChecks(entry, run).map(gap => <p key={gap}>{gap}。</p>)}
          <p>独立复验 {basis.reviewed} 组一致，{basis.failed} 组重拍不符，{basis.missing} 组待复验。</p>
          <p>验收按检查项判定，独立复验按画面分组核对同条件的截图。图证一致不代表对应的检查项已通过。首次接手与签收分别记录。</p>
          {entry.recordTopics?.filter(row => row.proof?.round === run.id).map(row => <p key={row.start.id}>{row.start.milestone} ·
            {row.assessment ? row.assessment.misses?.length ? '接手未达标' : '接手达标' : '待核对初读'}</p>)}
          <div className="rt-links">{quoteLinks}<button onClick={() => setPanel('同轮图证')}>对照图证</button>
            <button onClick={() => setPanel('验收历程')}>查原轮次</button></div></>}
        <div className="rt-links">{onAccept && <button onClick={onAccept}>前往验收<ChevronRight /></button>}</div></>}
      {panel === '验收历程' && <>{!runs.length && <p>本版还没有验收记录。</p>}{runs.map(row =>
        <button className="rt-run" key={row.id} onClick={() => openRun(row, 'CDS 判定依据')}>{date(row.createdAt)}
          <small>{row.id} · {row.commit.slice(0, 10)}</small><b>{roundFacts(version, row).result} · {row.signed ? '已签收' : '未签收'}</b></button>)}</>}
      {panel === '同轮图证' && <><p>{run ? 'V' + run.version + ' · ' + run.id + ' · 构建 ' + run.commit : '本版还没有验收运行。'}</p>
        {pair ? <><ShotPicker value={pair[0]} change={setProofKey} labels={shots.map(([key]) => label(key))} />
          <h3>{selectedReview ? selectedReview.matched ? '这组图证复验一致' : '这组图证重拍不符' : '这组图证还没有复验结论'}</h3>
          {selectedReview?.matched === false && <div className="rt-warning">下方是同一轮的参考图和页面实拍，缺少独立复验时的重拍图。仅凭这两张图无法判断重拍时哪一处发生了变化。</div>}
          <p>{pair[1].dataset && '数据集 ' + pair[1].dataset}</p>
          {sources.some(src => src && unavailable.includes(src)) && <div className="rt-warning">这组图片未能加载。请切换画面，或稍后重新打开图证。</div>}
          <div className="rt-pair">{sources.map((src, i) => src && !unavailable.includes(src) ?
            <figure key={i} className="rt-photo">
              <img src={src} onError={() => setUnavailable(old => [...old, src])} alt={i ? '实拍' : '设计图'} />
              <figcaption><button data-image={i} onClick={() => { setPic(i); setPanel('查看大图'); }}>
                {i ? '同轮实拍' : '同轮设计图'}<ScanEye aria-hidden />
              </button></figcaption>
            </figure> :
            <p key={i}>缺少{i ? '实拍' : '设计图'}</p>)}</div>
          <p>这里对照设计图与真实页面实拍。独立重拍的结果请查判定依据。</p></> : <p>{snapshot ? '快照未收录这轮图证，请在原稿查看。' : '本轮还没有可打开的图证。'}</p>}
        <div className="rt-links">{proofOrigin && <button onClick={() => { setMsg(proofOrigin.line); setPanel('记录原文'); }}><CornerUpLeft />返回原话</button>}
          {quoteLinks}
          {fromPlan && <button data-return-plan onClick={() => {
            go(-2, true);
            restorePlanFocus.current = true;
            setPanel('');
          }}>返回后续计划</button>}
          {run && run.version !== version.version
            ? <button onClick={() => onProofVersion?.(run)}>前往 V{run.version} 查看本轮记录</button>
            : <><button onClick={() => setPanel('CDS 判定依据')}>判定依据</button>
              <button onClick={() => setPanel('验收历程')}>查看其他轮次</button></>}</div></>}
      {panel === '查看大图' && <><img src={sources[pic]} alt={pic ? '同轮实拍' : '同轮设计图'} />
        <div className="rt-links">{sources[1 - pic] && <button onClick={() => setPic(1 - pic)}>{pic ? '切到设计图' : '切到实拍'}</button>}
          <button onClick={() => setPanel('同轮图证')}>返回并排对照</button></div></>}
      {panel === '事件关系' && <>{!links.length && <p>还没有登记直接起因。可从原讨论查看问题和后续回复。</p>}
        {links.map(row => <section key={row.key}><h3>{row.title}</h3>{lineButton(source(row))}
          {row.event!.start.change && <button className="rt-diff" onClick={() => showChange(row)}>
            <b>{row.event!.start.change.type ?? '调整'}原计划</b> {brief(row.event!.start.change.before)}<ChevronRight /></button>}
          <div className="rt-lanes" data-causal-branch={row === fork || undefined}><div><b>直接起因</b>{row.event!.start.parents.length ? row.event!.start.parents.map(relation) : <p>没有登记起因</p>}</div>
            <div><b>后续提议</b>{row.event!.next.length ? [...row.event!.next].sort(byStart).map(relation) : <p>还没有后续</p>}</div></div>
          {row.lines.length > 1 && <div><b>对原提议的后续发言</b>{row.lines.slice(0, -1).reverse().map(lineButton)}</div>}
        </section>)}
        {rows.filter(row => row.lines.length > 1 && !links.includes(row)).map(row => <section key={row.key}><h3>{progress(row.lines[0])}</h3>
          <div className="rt-lanes"><div>原话{lineButton(source(row))}</div><div>最新回复{lineButton(row.lines[0])}</div></div></section>)}</>}
      {panel === '计划变更' && changeLine?.fact?.change && <>
        <h3>原计划</h3><p>{changeLine.fact.change.before}</p>
        {relation(changeLine.fact.change.from)}
        <h3>{changeLine.fact.change.type ?? '调整'}后</h3>{lineButton(changeLine)}
        <p>{changeLine.fact.change.reason}</p><p>以前的验收结果仍按原轮次保留。</p>
        <div className="rt-links">
          {reviewNote && changeLine === proposalChange && <button data-earlier-quote onClick={() => show(reviewNote)}>原计划原话<ChevronRight /></button>}
          {changeLine.cited && <button data-new-quote onClick={() => show(changeLine.cited!)}>调整后原话<ChevronRight /></button>}
        </div>
      </>}
      {panel === '目标与计划' && <>{requirement && <><h2>{requirement.title}</h2><small>工程提案 {requirement.proposalId} · 计划第 {requirement.planVersion} 版</small>
        <div className="rt-text"><ReadableNotes source={requirement.requirements} /></div></>}
        <h3>V{version.version} 的目标</h3>
        {version.goals?.map(goal => <section key={goal.id}><b>{goal.goal}</b><p>{goal.doneWhen}</p>
          <ul>{goal.items.map(id => <li key={id}>{id}　{version.acceptance.find(item => item.id === id)?.rule}</li>)}</ul>
        </section>)}
        {!version.goals?.length && <p>此版没有单列目标。可查看交付资料中的原始说明。</p>}
        {all.filter(line => line.version === version.version && (line.fact?.kind === '提议' ||
          line.fact?.kind === '回复' && line.fact.itemIds?.length)).map(lineButton)}
        <p>计划调整不改变历史轮次的验收结论。</p></>}
    </Modal>}
    </div>
  </>;
}
