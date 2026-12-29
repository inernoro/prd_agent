import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { ArrowRight, Check, CircleCheck, Clock3, LoaderCircle, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DecisionConfirmationSkeleton } from '@/components/skeletons/PageSkeletons';
import { ApiError } from '@/lib/api';
import { clearDecisionLink, readDecisionLink } from '@/lib/decisionConfirmation';
import type { DecisionConfirmationReview, DecisionConfirmationStatus } from '../../../src/shared/engineering-planning';
import { planningDecisionHref } from '../../../src/shared/engineering-planning-links';

type Link = NonNullable<ReturnType<typeof readDecisionLink>>;

// Do not route member sessions through a preview or replay an uncertain POST.
async function send<T extends DecisionConfirmationStatus>(link: Link, memberId?: string, signal?: AbortSignal): Promise<T> {
  const path = '/api/projects/' + encodeURIComponent(link.projectId) + '/planning/decision-confirmations/';
  const response = await fetch(path + (memberId ? 'confirm' : 'review'), {
    method: 'POST', credentials: 'same-origin', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ proposalId: link.proposalId, ticket: link.ticket, memberId }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, data, '无法核对这条决定');
  if (data?.projectId !== link.projectId || data.proposalId !== link.proposalId || !data.requestId) throw new Error('确认目标不符');
  return data;
}

function failure(error: unknown, submitting = false) {
  if (error instanceof ApiError) {
    if (error.status === 401) return '请登录 CDS 后重新打开确认链接。';
    if (error.status === 403) return '当前账号没有确认权限，请用有权限的项目成员账号登录。';
    if (error.status === 404) return '链接已被替换，或当前账号无法访问该项目。请核对账号和最新链接。';
    if (error.status === 410) return '链接已过期，请回到对话让 Agent 重新发起确认。';
    if (error.status === 409) {
      const reason = (error.body as { error?: string } | null)?.error;
      if (reason === 'already_confirmed') return '这条决定已经确认，无需重复操作。';
      if (reason === 'member_changed') return '登录账号已切换，请刷新后重新核对。';
      return '提案已处理或内容有变，请回到对话核对最新状态。';
    }
  }
  return submitting ? '未能核实提交结果。请刷新查看状态，或让 Agent 查询原请求。' : '暂时无法读取这条决定，请稍后刷新。';
}

export function DecisionConfirmationPage() {
  const { search } = useLocation();
  return <Confirmation key={search} handle={new URLSearchParams(search).get('resume')} />;
}

function Confirmation({ handle }: { handle: string | null }) {
  const [link] = useState(() => readDecisionLink(handle));
  const [review, setReview] = useState<DecisionConfirmationReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  useEffect(() => {
    if (!link) return;
    const controller = new AbortController();
    void send<DecisionConfirmationReview>(link, undefined, controller.signal).then(data => {
      if (data.status !== 'pending' || !data.member?.id || !data.draft?.title || !Number.isFinite(Date.parse(data.expiresAt))) {
        throw new Error('提案信息不完整');
      }
      if (!controller.signal.aborted) setReview(data);
    }).catch(err => { if (!controller.signal.aborted) setError(failure(err)); });
    return () => controller.abort();
  }, [link]);

  async function submitDecision() {
    if (!review || !link || busy || saved || error) return;
    setBusy(true);
    try {
      const result = await send(link, review.member.id);
      if (result.status !== 'confirmed' || !result.decisionId || result.requestId !== review.requestId
        || result.expectedVersion !== review.expectedVersion) throw new Error('未核对到确认回执');
      clearDecisionLink();
      setSaved(result.decisionId);
    } catch (err) { setError(failure(err, true)); }
    finally { setBusy(false); }
  }

  if (link && !error && !review) return <DecisionConfirmationSkeleton />;
  const draft = review?.draft;
  const amendment = review?.change?.change === 'amended';
  return <main className="h-dvh overflow-y-auto bg-background text-foreground">
    <section className="mx-auto flex min-h-full max-w-xl items-center px-4 py-8 [overflow-wrap:anywhere]">
      <div className="cds-auth-card space-y-5">
        <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <ShieldCheck className="size-5 shrink-0 text-primary" aria-hidden />
          <span>CDS{link && ' · ' + link.projectId}</span>
        </div>
        {!link || error || !review || !draft ? <div role="alert" className="space-y-3">
          <h1 className="text-xl font-semibold">决策确认</h1>
          <p className="text-sm leading-6">{error || '请从 Agent 对话中打开最新的完整链接。'}</p>
          {link && <Button asChild variant="outline"><a href={'/engineering-planning?project=' + encodeURIComponent(link.projectId)}>查看决策记录</a></Button>}
        </div> : saved ? <div role="status" className="space-y-4">
          <h1 className="flex items-center gap-2 text-xl font-semibold"><CircleCheck className="size-6 text-primary" aria-hidden />
            {amendment ? '修订已记录' : '决定已确认'}</h1>
          <p className="leading-7">{draft.title}</p>
          <p className="text-sm text-muted-foreground">可以返回对话，Agent 会核对这次确认的结果。</p>
          <Button asChild variant="outline"><a href={planningDecisionHref(link.projectId, saved)}>查看决策记录<ArrowRight aria-hidden /></a></Button>
        </div> : <>
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">{amendment ? '请确认这次修订' : '请确认这条决定'}</p>
            <h1 className="text-2xl font-semibold leading-snug tracking-tight">{draft.title}</h1>
          </div>
          <div className="space-y-2 text-sm leading-6">
            <p className="font-medium text-muted-foreground">为什么这样做</p>
            <p className="whitespace-pre-wrap text-base leading-7">{draft.rationale || draft.summary || '原提案未说明原因。'}</p>
            {draft.chosenOption && <p>选用方案　{draft.chosenOption}</p>}
            {draft.consequences && <p>影响　{draft.consequences}</p>}
          </div>
          <details className="text-sm leading-6 text-muted-foreground">
            <summary className="cursor-pointer">查看提案依据</summary>
            <div className="mt-2 space-y-1">
              {review.change && <p>原决定　{review.change.decisionId} · 第 {review.change.expectedVersion} 版</p>}
              {draft.rationale && draft.summary && draft.summary !== draft.rationale && <p>{draft.summary}</p>}
              <p>来源　{review.source.ref}</p>
              {draft.appliesTo?.map(item => <p key={item.kind + item.ref}>适用于　{item.ref}</p>)}
              {!!draft.resolves?.length && <p>关联债务　{draft.resolves.join('、')}</p>}
              {draft.owner && <p>负责人　{draft.owner}</p>}
              {draft.reviewAt && <p>回顾日期　{draft.reviewAt}</p>}
              {draft.provenance?.occurredOn && <p>决定日期　{draft.provenance.occurredOn}</p>}
              {draft.links?.map((item, index) => <p key={index}>{item.title}　{item.url}</p>)}
            </div>
          </details>
          <div className="space-y-3 border-t border-border pt-4">
            <p className="text-sm">将以 <strong>{review.member.label}</strong> 的身份{amendment ? '保存修订，原状态保持不变。' : '确认并写入决策记录。'}</p>
            <Button type="button" className="min-h-[3.25rem] w-full text-base" disabled={busy} onClick={submitDecision}>
              {busy ? <LoaderCircle className="animate-spin" aria-hidden /> : <Check aria-hidden />}
              {busy ? '正在确认…' : amendment ? '确认修订' : '确认并记录'}
            </Button>
            <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
              <Clock3 className="size-4" aria-hidden />链接仅可使用一次，至
              <time dateTime={review.expiresAt}>{new Date(review.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}</time>有效
            </p>
          </div>
        </>}
      </div>
    </section>
  </main>;
}
