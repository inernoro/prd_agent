import { useEffect, useState, type FormEvent } from 'react';
import { Check } from 'lucide-react';
import { designImplementationTargetVersion, designSlots, type DesignAuthor, type DesignEntry, type DesignFeedback, type DesignFeedbackAction, type DesignFeedbackProof, type DesignFeedbackSeat,
  type DesignWorkspace } from '../../../../src/shared/design-workspace';
import { checkFeedbackLanguage, feedbackActionLabels, feedbackDuration, feedbackHandover, feedbackProgramProof,
  feedbackSeatNames, feedbackTurnActions, feedbackTurnClock } from '../../../../src/shared/design-feedback';
import { designPath, designPublisherLabel, slotNames, type DesignCommand } from './design-ui';
import { dateLabel, usePlanningRead } from '../engineering-planning/planning-ui';
import { ActorTag } from './DesignActorTag';
import './design-feedback-turn.css';

type Handover = ReturnType<typeof feedbackHandover>;

export function DesignFeedbackHandover({ entry, row, permissions, busy, command, refresh, showHistory = true }: {
  entry: DesignEntry; row: DesignFeedback; permissions: DesignWorkspace['permissions']; busy: boolean; command: DesignCommand;
  refresh?: () => void;
  showHistory?: boolean;
}) {
  const hand = feedbackHandover(row);
  const proofs = row.stage ? entry.runs.slice().reverse().flatMap(run =>
    Object.keys(run.programEvidence ?? {}).flatMap(key => {
      const [screenId, value] = key.split('/');
      const slot = designSlots.find(item => item === value);
      const proof = slot && feedbackProgramProof(entry, row, run, screenId, slot);
      return proof ? [proof] : [];
    })) : [];
  const figures = row.stage === 'done' ? new Set(row.transitions?.flatMap(step => step.proof ? [step.proof.imageId] : [])).size
    : row.attachments?.length ?? 0;
  if (row.turn) return <FeedbackTurn key={row.turn.no + '/' + row.stage} entry={entry} row={row} permissions={permissions}
    busy={busy} command={command} proofs={proofs} refresh={refresh} showHistory={showHistory} />;
  const canAssign = permissions.feedback && (permissions.human ?? permissions.review) && row.status !== 'closed'
    && entry.versions.some(version => version.highlights) && (permissions.steward || (hand.confirmer ?? row.author).id === permissions.actorId);
  return <><HandoverBar key={hand.stage} hand={hand} canAct={Boolean(row.stage && permissions.feedback)}
    human={permissions.human ?? permissions.review} actorId={permissions.actorId} busy={busy} proofs={proofs} figures={figures}
    onStage={(action, body, proof) => command('feedback.stage', { designId: entry.id, feedbackId: row.id, body, action,
      expectedStage: hand.stage, ...(proof ? { proof: { runId: proof.runId, screenId: proof.screenId, slot: proof.slot } } : {}) })} />
    {canAssign && <details className="dw-clock-assign"><summary>补上处理人</summary><FeedbackAssignee entry={entry} busy={busy}
      submit={handlerId => command('turn.assign', { designId: entry.id, feedbackId: row.id, handlerId })} /></details>}
  </>;
}

function FeedbackAssignee({ entry, busy, submit }: {
  entry: DesignEntry; busy: boolean; submit: (handlerId: string) => Promise<boolean>;
}) {
  const data = usePlanningRead<{ items: DesignAuthor[] }>(designPath(entry.projectId) + '?view=assignees', 0);
  return <form className="dw-fl-stage-form" onSubmit={event => {
    event.preventDefault();
    const chosen = new FormData(event.currentTarget).get('handler');
    if (typeof chosen === 'string' && chosen) void submit(chosen);
  }}>
    <label>处理人<select name="handler" required defaultValue=""><option value="" disabled>选项目中的处理人</option>
      {data.data?.items.map(actor => <option key={actor.id} value={actor.id}>{actor.label}</option>)}</select></label>
    {data.error && <p role="alert">{data.error}</p>}
    <button type="submit" className="ep-button" disabled={busy || !data.data?.items.length}>保存</button>
  </form>;
}

function FeedbackTurn({ entry, row, permissions, busy, command, proofs, refresh, showHistory }: {
  entry: DesignEntry; row: DesignFeedback; permissions: DesignWorkspace['permissions']; busy: boolean; command: DesignCommand;
  proofs: DesignFeedbackProof[];
  refresh?: () => void;
  showHistory: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  const [asking, setAsking] = useState<DesignFeedbackAction>();
  const clock = feedbackTurnClock(row, now)!;
  const { turn, roles, holder } = clock;
  const assignees = usePlanningRead<{ items: DesignAuthor[] }>(asking === 'reassign' ? designPath(entry.projectId) + '?view=assignees' : null, 0);
  useEffect(() => {
    if (!holder) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [holder?.id]);
  useEffect(() => { if (clock.overdue && turn.seat !== 'confirmer') refresh?.(); }, [clock.overdue, turn.seat, refresh]);
  const canAct = permissions.feedback && holder?.id === permissions.actorId && (!clock.overdue || turn.seat === 'confirmer');
  const moves = (row.transitions ?? []).filter(event => event.turn !== undefined);
  const version = entry.versions.find(version => version.version === designImplementationTargetVersion(entry)) ?? entry.versions.at(-1);
  const steps = feedbackTurnActions(row);
  const usable = proofs.filter(proof => entry.runs.find(run => run.id === proof.runId)?.version === version?.version);
  const history = row.transitions ?? [];
  const sameRound = history.slice(history.map(event => ['return', 'reassign'].includes(event.action)).lastIndexOf(true) + 1);
  const former = [...sameRound].reverse().find(event => event.round === turn.round && event.proof)?.proof;
  const reusable = asking === 'confirm' ? usable.find(proof => proof.imageId === former?.imageId) : undefined;
  const needsProof = asking === 'confirm' || asking === 'deliver' || asking === 'verify';
  const needsRule = asking === 'return' || asking === 'reassign';
  const choices = asking === 'verify' ? usable.filter(proof => entry.runs.find(run => run.id === proof.runId)
    ?.programEvidence?.[`${proof.screenId}/${proof.slot}`]?.review?.by === permissions.actorId) : usable;
  const apply = (action: string, fields: Record<string, unknown>) => command(action, { designId: entry.id, feedbackId: row.id, turn: turn.no, ...fields });
  const label = (action?: DesignFeedbackAction) => action === 'confirm' ? '确认完结' : action ? feedbackActionLabels[action] : '';
  const next = asking === 'deliver' ? (roles.raiser.kind === 'person' ? roles.confirmer : roles.raiser) : asking === 'verify' ? roles.confirmer
    : asking === 'return' && turn.round >= 2 ? roles.confirmer : needsRule ? roles.handler : undefined;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const body = String(fields.get('body') ?? '').trim();
    const proof = choices.find(proof => proof.imageId === fields.get('proof')) ?? reusable;
    if (!body || needsProof && !proof) return;
    const ok = asking === 'take' ? await apply('turn.start', { body }) : await apply('turn.finish', {
      action: asking, body, ...(fields.get('ruleId') ? { ruleId: fields.get('ruleId') } : {}),
      ...(fields.get('handler') ? { handlerId: fields.get('handler') } : {}),
      ...(proof ? { proof: { runId: proof.runId, screenId: proof.screenId, slot: proof.slot } } : {}),
    });
    if (ok) setAsking(undefined);
  };
  return <section className="dw-fl-handover dw-feedback-turn" data-stage={row.stage} data-overdue={clock.overdue || undefined}>
    <p className="dw-clock-head"><strong>{holder ? <>轮到 <ActorTag author={holder} /></> : '已完结'}</strong>
      {holder ? <span>第 {turn.no} 步 · {clock.overdue ? '超时 ' + feedbackDuration(-clock.remaining) : '还剩 ' + feedbackDuration(clock.remaining)}</span>
        : <span>共 {moves.length} 步</span>}</p>
    <ul className="dw-clock-seats">{(Object.entries(roles) as Array<[DesignFeedbackSeat, DesignAuthor | undefined]>).map(([seat, actor]) =>
      <li key={seat} data-on={Boolean(holder) && turn.seat === seat || undefined}>
        <span>{feedbackSeatNames[seat]}</span>
        <strong>{actor ? <ActorTag author={actor} /> : '未指定'}</strong>
        <small>{holder && turn.seat === seat ? `已用 ${feedbackDuration(clock.limit - clock.remaining)}` : !holder ? '已完结' : '等待'}</small>
      </li>)}</ul>
    {holder && <p className="dw-clock-now">{turn.start ? <span><ActorTag author={turn.start.by} /> {dateLabel(turn.start.at)} 收到，开始做</span> : '还没点收到'}
      {!canAct && <span> · 还没轮到你</span>}</p>}
    {canAct && !asking && <div className="dw-fl-acts">{!turn.start
      ? <button type="button" className="ep-button ep-button--primary" data-action={row.stage === 'raised' ? 'stage-take' : 'turn-start'}
        disabled={busy} onClick={() => row.stage === 'raised' ? setAsking('take') : void apply('turn.start', {})}>收到，开始做</button>
      : steps.map(step => <button type="button" key={step} className="ep-button" data-action={'stage-' + step}
        disabled={busy} onClick={() => setAsking(step)}>{label(step)}</button>)}</div>}
    {asking && canAct && <form className="dw-fl-stage-form" onSubmit={event => void submit(event)}>
      <label>{asking === 'take' ? '打算怎么处理' : '一句话结论'}<input name="body" required maxLength={40} autoFocus /></label>
      {needsRule && <label>尚未满足的验收项<select name="ruleId" required defaultValue=""><option value="" disabled>选择验收项</option>
        {version?.acceptance.map(rule => <option key={rule.id} value={rule.id}>{rule.id} · {rule.rule}</option>)}</select></label>}
      {asking === 'reassign' && <label>交给谁<select name="handler" defaultValue=""><option value="">交给原处理人</option>
        {assignees.data?.items.filter(actor => actor.id !== roles.handler?.id).map(actor =>
          <option key={actor.id} value={actor.id}>{actor.label}</option>)}</select></label>}
      {needsProof && (choices.length ? <label>本次部署的程序证据<select name="proof" defaultValue={reusable?.imageId ?? (choices.length === 1 ? choices[0].imageId : '')} required>
        <option value="">选择同条件实拍</option>{choices.map(proof => <option key={proof.imageId} value={proof.imageId}>
          {proof.screenId} · {slotNames[proof.slot]} · {proof.commit.slice(0, 8)}</option>)}</select></label>
        : <p className="dw-fl-hint" role="alert">还没有可用证据。请先到验收页取证或复验。</p>)}
      <div className="dw-dl-compose-actions"><button type="button" className="ep-button" onClick={() => setAsking(undefined)}>取消</button>
        <button type="submit" className="ep-button ep-button--primary" disabled={busy || needsProof && !choices.length}>
          {asking === 'take' ? '接手' : next ? '提交，交给' + designPublisherLabel(next.label) : '提交并完结'}</button></div>
    </form>}
    {showHistory && <DesignFeedbackTurnHistory row={row} />}
  </section>;
}

export function DesignFeedbackTurnHistory({ row }: { row: DesignFeedback }) {
  const [showAll, setShowAll] = useState(false);
  const moves = (row.transitions ?? []).filter(event => event.turn !== undefined);
  if (!row.turn || !moves.length) return null;
  const recent = moves.slice(showAll ? 0 : -3).reverse();
  return <div className="dw-clock-moves-wrap">
    <ol className="dw-clock-moves" aria-label="每一步">{recent.map((move, index) => {
      const result = [move.body, move.next && '→ ' + feedbackSeatNames[move.next],
        move.proof && `${move.proof.screenId} · ${move.proof.commit.slice(0, 8)}`].filter(Boolean).join(' · ');
      const action = feedbackActionLabels[move.action];
      const title = [designPublisherLabel(move.author.label), action, result].filter(Boolean).join(' · ');
      return <li key={move.at + index} className="dw-clock-move">
        <time dateTime={move.at}>{dateLabel(move.at)}</time>
        <span title={title}><strong><ActorTag author={move.author} /> · {action}</strong>{result && ` · ${result}`}</span>
      </li>;
    })}</ol>
    {moves.length > 3 && <button type="button" className="ep-link" data-action="moves-all" aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>
      {showAll ? '只看最近 3 步' : '看全部 ' + moves.length + ' 步'}</button>}
  </div>;
}

const stageSteps: [Handover['stage'][], string][] = [[['raised'], '提出'], [['working', 'returned'], '处理'], [['review'], '待确认'], [['done'], '完结']];
function HandoverBar({ hand, canAct, human, actorId, busy, proofs, figures, onStage }: {
  hand: Handover; canAct: boolean; human: boolean; actorId?: string; busy: boolean; proofs: DesignFeedbackProof[]; figures: number;
  onStage: (action: DesignFeedbackAction, body: string, proof?: DesignFeedbackProof) => Promise<boolean>;
}) {
  const [asking, setAsking] = useState<DesignFeedbackAction>();
  const [note, setNote] = useState('');
  const [imageId, setImageId] = useState('');
  const at = stageSteps.findIndex(([stages]) => stages.includes(hand.stage));
  const actions: DesignFeedbackAction[] = canAct && hand.holder && hand.holder.id === actorId
    ? hand.stage === 'raised' ? ['take'] : hand.stage === 'review' ? (human ? ['confirm', 'return'] : ['return']) : ['deliver'] : [];
  const selection = asking && actions.includes(asking) ? asking : undefined;
  const label = (action: DesignFeedbackAction) => action === 'confirm' ? '确认完结' : feedbackActionLabels[action];
  const needProof = selection === 'confirm' || selection === 'deliver';
  const proof = proofs.find(row => row.imageId === imageId) ?? (proofs.length === 1 ? proofs[0] : undefined);
  const issue = note.trim() ? checkFeedbackLanguage(note, '').problems[0] : undefined;
  return <div className="dw-fl-handover" data-stage={hand.stage}>
    <ol className="dw-fl-steps">{stageSteps.map(([, label], index) => <li key={label} data-on={index === at || undefined} data-past={index < at || undefined}>
      <b>{index < at ? <Check size={12} aria-hidden /> : index + 1}</b>{hand.stage === 'returned' && index === 1 ? '退回重做' : label}</li>)}</ol>
    <p className="dw-fl-who-line"><span><ActorTag author={hand.raiser} /> 提出</span><span aria-hidden>→</span>
      <span>{hand.handler ? <><ActorTag author={hand.handler} /> 处理</> : '还没指定交接方'}</span>
      {hand.confirmer && <span><ActorTag author={hand.confirmer} /> 确认</span>}
      {hand.holder ? <span className="dw-fl-ball">轮到 <ActorTag author={hand.holder} />{hand.owed > 0 && ` · 欠 ${hand.owed} 句`}</span>
        : <span className="dw-fl-ball">{hand.stage === 'done' ? `完结${figures ? ` · ${figures} 张证据图` : ''}` : '待指定处理人'}</span>}
      {hand.stall && <span className="dw-fl-stall" data-stall={hand.stall}>{hand.stall === 'bad' ? `停了 ${hand.stalledDays} 天，需要人介入` : `停了 ${hand.stalledDays} 天`}</span>}</p>
    {actions.length > 0 && !selection && <span className="dw-fl-acts">{actions.map(action => <button key={action} type="button"
      className={action === 'return' ? 'ep-button' : 'ep-button ep-button--primary'} data-action={`stage-${action}`}
      onClick={() => { setAsking(action); setNote(''); setImageId(''); }}>{label(action)}</button>)}</span>}
    {selection && <form className="dw-fl-stage-form" onSubmit={async event => {
      event.preventDefault();
      if (issue || needProof && !proof) return;
      if (await onStage(selection, note.trim(), needProof ? proof : undefined)) { setAsking(undefined); setNote(''); }
    }}>
      <label><span className="dw-fl-lab">{selection === 'take' ? '打算怎么处理' : selection === 'return' ? '哪里还需要修改' : '一句话结论'}</span>
        <input value={note} onChange={event => setNote(event.target.value)} required maxLength={40} autoFocus /></label>
      {issue && <p className="dw-fl-hint" role="status">{issue}</p>}
      {needProof && (proofs.length ? <label>选择本次运行的程序截图<select required value={proof?.imageId ?? ''} onChange={event => setImageId(event.target.value)}>
        <option value="">选择截图</option>{proofs.map(row => <option key={row.imageId} value={row.imageId}>{row.screenId} · {slotNames[row.slot]} · {row.commit.slice(0, 8)}</option>)}
      </select></label> : <p className="dw-fl-hint" role="alert">还没有程序截图。请先到验收页为需要核对的画面取证。</p>)}
      <span className="dw-dl-compose-actions"><button type="button" className="ep-button" onClick={() => setAsking(undefined)}>取消</button>
        <button type="submit" className="ep-button ep-button--primary" disabled={busy || !note.trim() || Boolean(issue) || needProof && !proof}>{label(selection)}</button></span>
    </form>}
  </div>;
}
