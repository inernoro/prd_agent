import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Bot, ChevronDown, User } from 'lucide-react';
import { controlDuration, designAssigneeRecentDays, type DesignActivityRow, type DesignAssignee, type DesignControlState, type DesignControlView, type DesignShipping } from '../../../../src/shared/design-control';
import { designImplementationTargetVersion, type DesignAuthor, type DesignEntry } from '../../../../src/shared/design-workspace';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import { actorNames, actorOf } from './DesignConversation';
import { designPath, designPublisherLabel, type DesignCommand } from './design-ui';
import './design-control.css';

/*
 * 现在谁在做。一份稿件同一时间只有一个人拿着；交出去以后对方点了「收到，开始做」才算开始。
 * 状态、到哪一步了、最近动静都由服务端算好，这里只负责说人话和发命令。
 */
const stateNames: Record<DesignControlState, string> = { idle: '没人在做', waiting: '等收到', working: '正在做', stalled: '可能停了' };
const deploymentStates = { live: '已上线', pending: '还没上线', unknown: '没查到' };
const isAgent = (person: DesignAuthor) => actorOf(person) !== 'person';
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const at = (value: string) => Number.isFinite(Date.parse(value)) ? clock.format(new Date(value)) : '';
const since = (value: string, now: number) => controlDuration(now - Date.parse(value));
const ago = (value: string, now: number) => now - Date.parse(value) < 60_000 ? '刚刚' : `${since(value, now)}前`;
const assigneeLabel = (person: DesignAuthor) => {
  const label = designPublisherLabel(person.label), role = actorNames[actorOf(person)];
  return isAgent(person) && label !== role && !label.startsWith(role + ' · ') ? `${role} · ${label}` : label;
};

/** 设计库卡片上的短词，代替日期；没人拿着时返回空。 */
export function controlShort(view?: DesignControlView) {
  if (!view?.control) return undefined;
  const { state, mine, control } = view;
  return { state, mine, title: `${designPublisherLabel(control.holder.label)} · ${control.accepted?.doing ?? control.note}`,
    text: state === 'waiting' ? mine ? '等你收到' : '等对方收到' : state === 'stalled' ? '可能停了' : mine ? '你在做' : '正在做' };
}

function shipSteps(ship: DesignShipping) {
  const { live } = ship;
  const steps: Array<{ key: string; name: string; done: boolean; note: string; unknown?: boolean }> = [
    { key: 'pick', name: '定版本', done: ship.version !== undefined, note: ship.version === undefined ? '还没定' : `实施 V${ship.version}` },
    { key: 'code', name: '写代码', done: ship.pullRequest !== undefined, note: ship.pullRequest === undefined ? '还没开始' : `PR #${ship.pullRequest}` },
    { key: 'check', name: '验收', done: ship.acceptance === 'passed', note: { none: '还没查', failed: '还没通过', passed: '通过' }[ship.acceptance] },
    { key: 'merge', name: '合并', done: ship.mergeState === 'merged', unknown: ship.mergeState === 'unknown',
      note: ship.merged ? at(ship.merged.at) : { merged: '合并了', open: '还没合并', unknown: '没查到' }[ship.mergeState] },
    { key: 'live', name: '上线', done: Boolean(live?.done), unknown: !live,
      note: !live ? '没查到' : live.done ? live.at ? at(live.at) : '上线了' : live.version ? `主站是 V${live.version}` : '主站没有' },
  ];
  const current = steps.findIndex(step => !step.done && !step.unknown);
  return steps.map((step, index) => ({ ...step, now: index === current }));
}

function Name({ person }: { person: DesignAuthor }) {
  const label = designPublisherLabel(person.label), role = actorNames[actorOf(person)];
  return <span className="dw-ctl-name">{isAgent(person) ? <Bot aria-hidden /> : <User aria-hidden />}{label}{isAgent(person) && label !== role && <small>{role}</small>}</span>;
}

type Fresh = { items: Array<DesignControlView & { designId: string }>; shipping?: DesignShipping; activity?: DesignActivityRow[] };

export function DesignControlBar({ entry, actorId, canWrite, steward, busy, command, open, onOpen, detailsRevision }: {
  entry: DesignEntry; actorId?: string; canWrite: boolean; steward: boolean; busy: boolean; command: DesignCommand; open: boolean;
  onOpen: (open: boolean) => void; detailsRevision: number;
}) {
  const root = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLButtonElement>(null);
  const [form, setForm] = useState<'give' | 'reclaim'>();
  const [to, setTo] = useState('');
  const [morePeople, setMorePeople] = useState(false);
  const [note, setNote] = useState('');
  // 对方收到、中断都发生在别处：页面开着时每分钟重读一次，回到页面也重读，不靠用户刷新。
  const [pulse, setPulse] = useState(0);
  useEffect(() => {
    const again = () => { if (document.visibilityState === 'visible') setPulse(value => value + 1); };
    const timer = window.setInterval(again, 60_000);
    document.addEventListener('visibilitychange', again);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', again); };
  }, []);
  const [base, setBase] = useState({ entry, pulse: 0 });
  if (base.entry !== entry) setBase({ entry, pulse });
  const refreshing = pulse > base.pulse;
  const detailsScope = JSON.stringify([entry.projectId, entry.id, designImplementationTargetVersion(entry), entry.pullRequest, detailsRevision]);
  const details = usePlanningRead<Fresh>(entry.controlDetailsDeferred || refreshing
    ? `${designPath(entry.projectId)}?view=control&designId=${encodeURIComponent(entry.id)}` : null, `${detailsScope}\n${pulse}`);
  const currentDetails = details.loading ? undefined : details.data;
  const [lastDetails, setLastDetails] = useState<{ scope: string; value: Fresh }>();
  useEffect(() => {
    if (currentDetails) setLastDetails({ scope: detailsScope, value: currentDetails });
  }, [currentDetails, detailsScope]);
  const fresh = currentDetails ?? (lastDetails?.scope === detailsScope ? lastDetails.value : undefined);
  const view = (refreshing ? fresh?.items?.find(row => row.designId === entry.id) : undefined) ?? entry.control;
  const ship = fresh?.shipping ?? entry.shipping;
  const activity = fresh?.activity ?? entry.activity ?? [];
  const control = view?.control, accepted = control?.accepted;
  const people = usePlanningRead<{ items: DesignAssignee[] }>(form ? designPath(entry.projectId) + '?view=assignees' : null, 0);

  useEffect(() => { setForm(undefined); setNote(''); setTo(''); }, [control?.id, accepted?.at, open]);
  useEffect(() => { setMorePeople(false); setTo(''); }, [form]);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) onOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // 先关这个面板，不让画布的 Escape 同时退出别的层。
      event.stopPropagation();
      onOpen(false);
      line.current?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape, true); };
  }, [open, onOpen]);

  if (!view || (!control && !view.events.length && !canWrite)) return null;
  const now = Date.now(), { state, needsAttention: late } = view, mine = Boolean(view.mine);
  const name = control ? designPublisherLabel(control.holder.label) : '';
  const doing = accepted?.doing ?? control?.note ?? '';
  const send = (type: string, fields: Record<string, unknown> = {}) => command(type, { designId: entry.id, ...(control ? { controlId: control.id } : {}), ...fields });
  const canReclaim = Boolean(control && !mine && canWrite && (steward || control.from.id === actorId));
  const steps = ship && shipSteps(ship);
  const checking = entry.controlDetailsDeferred && details.loading && !ship;
  const online = checking ? '正在核对上线状态' : !ship?.live ? '没查到上线没有' : ship.live.done ? '已上线' : '没上线';

  const you = !control ? '现在不用你做什么。' : mine ? state === 'waiting' ? '等你：点「收到，开始做」。' : '在你手上：做完点「做完了，交出去」。'
    : late && canReclaim ? state === 'waiting' ? `${name}一直没收到，你可以收回来换人。` : `${name}可能停了，你可以收回来换人。` : '现在不用你做什么。';
  const title = !control ? '现在没人在做' : state === 'waiting' ? mine ? `交给你了：${doing}` : `等${name}收到`
    : state === 'stalled' ? `${mine ? '你' : name}可能停了` : `${mine ? '你在做' : `${name}正在做`}：${doing}`;
  const time = !control ? '' : state === 'stalled' ? `${since(view.lastActiveAt!, now)}没动静`
    : now - Date.parse(accepted?.at ?? control.givenAt) < 60_000 ? '刚开始' : `已 ${since(accepted?.at ?? control.givenAt, now)}`;

  const self: DesignAssignee | undefined = control && actorId ? { id: actorId, label: '先回到我手上', kind: 'person' } : undefined;
  const choices = [...(form === 'reclaim' && self ? [self] : []), ...(people.data?.items ?? []).filter(person => person.id !== control?.holder.id)];
  const cutoff = now - designAssigneeRecentDays * 86_400_000;
  const usual = (person: DesignAssignee) => actorOf(person) === 'person'
    || (person.kind === 'design-agent' || person.kind === 'impl-agent') && Date.parse(person.activeAt ?? '') >= cutoff;
  const recommended = choices.filter(usual);
  const others = choices.filter(person => !usual(person));
  const preferred = (form === 'give' ? recommended.find(person => person.id === control?.from.id) : undefined) ?? recommended[0];
  const target = (morePeople ? choices : recommended).find(person => person.id === to) ?? preferred;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form || !target || !note.trim()) return;
    if (await send(form === 'give' ? 'control.give' : 'control.reclaim', { toId: target.id, note: note.trim() })) setForm(undefined);
  };
  const moves = activity.slice(0, 4);
  const handed = view.events.filter(row => row.kind !== 'accept' && !(row.kind === 'give' && row.to?.id === row.by.id)).slice(-3).reverse();

  return <div className="dw-ctl" ref={root} data-state={state}
    data-mine={mine || undefined} data-late={late || undefined}>
    <button type="button" ref={line} className="dw-ctl-line" data-action="control-open" aria-expanded={open} onClick={() => onOpen(!open)}
      title={[title, time, online].filter(Boolean).join(' · ')}>
      <i aria-hidden /><b>{title}</b>{time && <small>{time}</small>}<em className="dw-ctl-live" data-on={ship?.live?.done || undefined}>{online}</em><ChevronDown aria-hidden /></button>
    {mine && canWrite && state === 'waiting' && <button type="button" className="ep-button ep-button--primary dw-ctl-go" data-action="control-accept" disabled={busy}
      onClick={() => void send('control.accept')}>收到，开始做</button>}
    {mine && canWrite && accepted && <button type="button" className="ep-button dw-ctl-go" data-action="control-pass" disabled={busy}
      onClick={() => { onOpen(true); requestAnimationFrame(() => setForm('give')); }}>做完了，交出去</button>}
    {open && <section className="dw-ctl-panel" data-design-panel="control" role="dialog" aria-label="现在谁在做">
      <header><h3>现在谁在做</h3><span className="dw-ctl-state">{stateNames[state]}</span></header>
      <p className="dw-ctl-you" data-you={mine || undefined}>{you}</p>
      {control && isAgent(control.holder) && <p className="dw-muted" data-testid="control-next-role">
        {control.holder.kind === 'impl-agent' ? '实现方完成取证后，交设计方独立复验。'
          : control.holder.kind === 'design-agent' ? '设计方核对方案和证据，需要修改时直接交给实现方。'
            : '请在原稿核对智能体角色。'}{!mine && '无需代为接手。'}
      </p>}
      {control ? <dl>
        <dt>谁</dt><dd><Name person={control.holder} />{mine && <small>（你）</small>}</dd>
        <dt>做什么</dt><dd>{doing}</dd>
        {control.from.id !== control.holder.id && <><dt>谁交的</dt><dd>{designPublisherLabel(control.from.label)} · {at(control.givenAt)}（{ago(control.givenAt, now)}）</dd></>}
        <dt>收到没有</dt><dd>{accepted ? `${at(accepted.at)} 收到，开始做` : <em data-wait>还没点收到{now - Date.parse(control.givenAt) >= 60_000 && `，已 ${since(control.givenAt, now)}`}</em>}</dd>
        {view.dueAt && <><dt>预计</dt><dd>{at(view.dueAt)} 前做完{now > Date.parse(view.dueAt) && <em>过了 {since(view.dueAt, now)}</em>}
          {mine && canWrite && <button type="button" className="ep-link" data-action="control-extend" disabled={busy} onClick={() => void send('control.extend')}>再要 1 小时</button>}</dd></>}
        {view.lastActiveAt && <><dt>最近动静</dt><dd>{at(view.lastActiveAt)}（{ago(view.lastActiveAt, now)}）</dd></>}
      </dl> : <p className="dw-ctl-none">没有人拿着这份稿件。要谁接着做，就交给谁。</p>}
      {!form && canWrite && <div className="dw-ctl-acts">
        {(!control || mine && accepted) && <button type="button" className="ep-button ep-button--primary" data-action="control-form-pass" onClick={() => setForm('give')}>{control ? '做完了，交出去' : '交给谁'}</button>}
        {mine && !accepted && <button type="button" className="ep-button" data-action="control-form-pass" onClick={() => setForm('give')}>不该我做，交给别人</button>}
        {mine && accepted && <button type="button" className="ep-link" data-action="control-done" disabled={busy} onClick={() => void send('control.finish')}>没有下一步了，结束</button>}
        {canReclaim && <button type="button" className={late ? 'ep-button ep-button--primary' : 'ep-button'} data-action="control-form-recall" onClick={() => setForm('reclaim')}>收回来</button>}
        {canReclaim && state === 'working' && <small>对方还在做，收回前先问一句</small>}
      </div>}
      {form && <form onSubmit={submit}>
        <label>{form === 'give' ? '交给谁' : '收回来以后交给谁'}<select value={target?.id ?? ''} disabled={!recommended.length && (!morePeople || !others.length)}
          onChange={event => setTo(event.target.value)}>
          {!recommended.length && <option value="">{people.error ? '名单读取失败' : people.loading ? '正在读取名单'
            : morePeople ? '选一位接手人' : others.length ? '展开更多查看接手人' : '没有可以接手的人'}</option>}
          {recommended.map(person => <option key={person.id} value={person.id}>{assigneeLabel(person)}</option>)}
          {morePeople && <optgroup label="其他接手人">{others.map(person =>
            <option key={person.id} value={person.id}>{assigneeLabel(person)}</option>)}</optgroup>}
        </select></label>
        {others.length > 0 && <button type="button" className="ep-link dw-ctl-more-people" aria-expanded={morePeople}
          onClick={() => { if (morePeople && others.some(person => person.id === to)) setTo(''); setMorePeople(!morePeople); }}>
          {morePeople ? '收起更多' : `更多（${others.length}）`}
        </button>}
        {people.error && <p role="alert">接手人名单读取失败：{people.error}</p>}
        <label>{form === 'give' ? '要对方做什么' : '为什么收回来'}<input value={note} onChange={event => setNote(event.target.value)} maxLength={80} required autoFocus /></label>
        <p>{form === 'reclaim' ? `${name}马上写不进来，能继续看。${target?.id === actorId ? '回到你手上以后，也要点「收到」。' : ''}` : target ? `${designPublisherLabel(target.label)}点「收到」之前，这里写「等收到」。` : '先选接手的人。'}</p>
        <div className="dw-ctl-acts"><button type="submit" className="ep-button ep-button--primary" disabled={busy || !note.trim() || !target}>{form === 'reclaim' ? '收回来' : target ? `交给${designPublisherLabel(target.label)}` : '交出去'}</button>
          <button type="button" className="ep-button" onClick={() => setForm(undefined)}>取消</button></div>
      </form>}
      {checking && <p role="status">正在读取上线状态和最近动静</p>}
      {entry.controlDetailsDeferred && details.error && <p role="alert">{fresh ? '上线状态刷新失败' : '上线状态读取失败'} <button type="button" className="ep-link" onClick={() => setPulse(value => value + 1)}>重试</button></p>}
      {steps && <section><h4>到哪一步了{!ship?.live && <small>查不到主站现在是哪一版</small>}</h4><ol className="dw-ctl-ship">{steps.map(step => <li key={step.key} data-ship={step.key} data-done={step.done || undefined} data-now={step.now || undefined} data-unknown={step.unknown || undefined}>
        <i aria-hidden /><b>{step.name}</b><small>{step.note}</small></li>)}</ol>
        {ship?.deployments?.length ? <ul className="dw-ctl-deployments" aria-label="应用部署状态">{ship.deployments.map(row => <li key={row.app} data-deployment={row.state}>
          <b>{row.label}</b> <span>{deploymentStates[row.state]}</span></li>)}</ul> : null}</section>}
      {moves.length > 0 && <section><h4>最近做过什么</h4><ol className="dw-ctl-moves">{moves.map(row => <li key={row.at + row.by.id + row.text}>
        <time dateTime={row.at}>{at(row.at)}</time><em data-write={row.write || undefined}>{row.write ? '写' : '看'}</em><span><b>{designPublisherLabel(row.by.label)}</b> {row.text}{row.ok ? '' : '，没成功'}{row.times > 1 ? ` ${row.times} 次` : ''}</span></li>)}</ol></section>}
      {handed.length > 0 && <section><h4>前面怎么交的</h4><ol className="dw-ctl-log">{handed.map(row => <li key={row.at + row.kind}>
        <time dateTime={row.at}>{at(row.at)}</time><span><b>{designPublisherLabel(row.by.label)}</b>{row.to && <> → <b>{designPublisherLabel(row.to.label)}</b></>}：{row.kind === 'reclaim' && '收回来，'}{row.body}</span></li>)}</ol></section>}
    </section>}
  </div>;
}
