import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, ChevronDown, Send } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { PageHeader } from '@/components/design/PageHeader';
import { directionPath, HandoffBar } from '@/components/emergence/Handoff';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { useEmergenceHandoff } from '@/components/emergence/useHandoff';
import { MarkdownContent } from '@/components/ui/MarkdownContent';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { createReviewSubmissionFromEmergence, getEmergencePlan, getReviewPlanIntake, getReviewSubmission, resendReviewFromEmergence } from '@/services';
import type { ReviewPlanIntake, ReviewResendMode } from '@/services/real/reviewAgent';

const ANSWERS = [['no', '不涉及'], ['yes', '涉及，写了'], ['gap', '涉及，还没写']] as const;

/** 评审要方案自己勾的规则。不勾会扣分，系统不替人判断 */
export function PlanChecks({ intake, value, onChange }: { intake: ReviewPlanIntake; value: Record<string, string>; onChange: (next: Record<string, string>) => void }) {
  const left = intake.checks.filter((c) => !value[c.id]).length;
  const [open, setOpen] = useState(true);
  if (!intake.checks.length) return null;
  return <section className="surface-inset rounded-xl p-4" data-testid="plan-checks" data-left={left}>
    <div className="flex items-center gap-3">
      <button type="button" aria-expanded={open} className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-left text-[14px] font-semibold text-token-primary max-md:min-h-11" onClick={() => setOpen(!open)}>
        全局规则检查清单<span className="text-[12px] font-normal text-token-muted">{left ? `还有 ${left} 条没勾` : '都勾了'}</span><ChevronDown size={14} aria-hidden style={{ rotate: open ? '180deg' : undefined }} /></button>
      {left > 0 && <Button variant="ghost" size="sm" className="max-md:min-h-11" data-testid="checks-rest" onClick={() => onChange({ ...Object.fromEntries(intake.checks.map((c) => [c.id, 'no'])), ...value })}>其余都不涉及</Button>}
    </div>
    <p className="mt-1 text-[12px] leading-5 text-token-muted">评审按这张清单扣分，没勾的当作没考虑。勾了「写了」，方案正文里也要找得到。</p>
    {open && <ul className="mt-2 grid gap-1">{intake.checks.map((c) => <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1.5">
      <span className="min-w-[200px] flex-1 text-[13px] text-token-primary">{c.text}<small className="block text-[12px] text-token-muted">{c.category}</small></span>
      <span role="radiogroup" aria-label={c.text} className="flex flex-wrap gap-1">{ANSWERS.map(([key, label]) => <button type="button" role="radio" key={key} aria-checked={value[c.id] === key} data-testid={`check-${key}`}
        className="toolbar-fill min-h-8 px-2.5 text-[12px] max-md:min-h-11" style={value[c.id] === key ? { background: 'var(--accent-primary)', color: 'var(--button-primary-fg)' } : { color: 'var(--text-secondary)' }}
        onClick={() => onChange({ ...value, [c.id]: key })}>{label}</button>)}</span>
    </li>)}</ul>}
  </section>;
}

/** 从涌现来的方案：服务端把方向、依据、要求、追问和试过的结果排好，看过就送，不用存成文件再上传 */
export function EmergencePlanPage({ workId, again }: { workId: string; /** 重送哪一份、按哪种重送 */ again?: { submissionId: string; mode: ReviewResendMode } }) {
  const navigate = useNavigate();
  const { handoff, error, gone, retry } = useEmergenceHandoff(workId);
  const [turn, setTurn] = useState(0);
  const [plan, setPlan] = useState<{ markdown?: string; error?: string }>({});
  const [intake, setIntake] = useState<ReviewPlanIntake>();
  const [checks, setChecks] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState('');
  const submissionId = handoff?.work.submissionId;
  useEffect(() => { if (submissionId && !again) navigate(`/review-agent/submissions/${submissionId}`, { replace: true }); }, [submissionId, again, navigate]);
  /* 重送时先放上次勾的，用户再改 */
  const againId = again?.submissionId;
  useEffect(() => {
    if (!againId) return;
    let alive = true;
    void getReviewSubmission(againId).then((r) => { if (alive && r.success) setChecks(r.data.submission.emergenceChecks ?? {}); });
    return () => { alive = false; };
  }, [againId]);
  useEffect(() => {
    let alive = true;
    void getEmergencePlan(workId).then((r) => { if (alive) setPlan((p) => p.error ? p : r.success ? { markdown: r.data.markdown } : { error: r.error?.message ?? '方案暂时排不出来，请稍后再试' }); });
    /* 规则清单读不到就没法送，也要说出来 */
    void getReviewPlanIntake().then((r) => { if (alive) { if (r.success) setIntake(r.data); else setPlan((p) => ({ error: p.error ?? r.error?.message ?? '评审的规则清单暂时读不到，请稍后再试' })); } });
    return () => { alive = false; };
  }, [workId, turn]);
  const reread = () => { setPlan({}); setTurn(turn + 1); if (error) retry(); };
  const send = async () => {
    setSending(true); setFailed('');
    const sent = again ? { result: await resendReviewFromEmergence(again.submissionId, again.mode, checks), id: again.submissionId }
      : await createReviewSubmissionFromEmergence(workId, checks).then((result) => ({ result, id: result.success ? result.data.submission.id : '' }));
    setSending(false);
    if (sent.result.success) navigate(`/review-agent/submissions/${sent.id}`, { replace: true });
    else setFailed(sent.result.error?.message ?? '没有送出去，请再试一次');
  };
  const problem = error ?? plan.error, back = () => handoff ? navigate(directionPath(handoff)) : navigate('/review-agent');
  return <div className="flex h-full min-h-0 flex-col gap-4" data-testid="plan-page">
    <PageHeader title={handoff ? `方案：${handoff.work.title}` : '方案'} onBack={back} backLabel="回到方向"
      actions={<Button variant="primary" size="sm" className="h-9 px-5 max-md:min-h-11" data-testid="plan-send" disabled={!plan.markdown || sending || !intake} onClick={() => void send()}>{sending ? <MapSpinner size={14} /> : <Send size={14} />}{again ? '重新送去评审' : '送去评审'}</Button>} />
    {problem ? gone ? <p role="alert" className="text-[14px] text-token-secondary">{problem}</p> : <ReadAgain text={problem} onRetry={reread} /> : !handoff || !plan.markdown ? <MapSectionLoader text="正在把方向排成方案" /> :
      <div className="grid min-h-0 flex-1 auto-rows-max grid-cols-1 gap-x-10 gap-y-6 overflow-y-auto lg:grid-cols-[minmax(0,1fr)_340px]" style={{ overscrollBehavior: 'contain' }}>
        <div className="flex min-w-0 flex-col gap-5 pb-8">
          {failed && <p role="alert" className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--semantic-danger-text)' }}><AlertCircle size={14} />{failed}</p>}
          <article className="text-[15px] leading-7 text-token-primary" data-testid="plan-body"><MarkdownContent content={plan.markdown} /></article>
          {intake && <PlanChecks intake={intake} value={checks} onChange={setChecks} />}
        </div>
        <aside className="flex flex-col gap-5 pb-8">
          <section data-testid="plan-notifies"><h2 className="text-[14px] font-semibold text-token-primary">送出去以后</h2>
            <p className="mt-1 text-[13px] leading-6 text-token-secondary">评完的结果会挂回这条方向，也会提醒你。评审管理员能看到方案全文。
              {intake?.notifies.length ? `评审结果和总评会发到：${intake.notifies.map((n) => n.name + (n.mentionAll ? '（会提醒所有人）' : '')).join('、')}。` : intake ? '没有配置通知群，不会发到群里。' : ''}</p></section>
          <HandoffBar workId={workId} />
        </aside>
      </div>}
  </div>;
}
