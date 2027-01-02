import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, Laptop, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';

type ProjectChoices = { repository: string; choices: { id: string; name: string; slug: string }[] };
type Review = { extendCollaboration?: true; projectCollaboration?: true; createProjectGrant?: true; deviceLabel?: string; accountId: string; accountName: string; projectId: string; projectName: string; repository: string };

// Browser proofs must stay on this control origin. Widget passthrough strips
// dashboard credentials and is intentionally rejected by self-confirm.
async function confirmDevice<T>(path: string, body: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new ApiError(response.status, data, '暂时无法确认设备');
  return data as T;
}

function recoveryHint(error: unknown): string {
  if (error instanceof ApiError && typeof error.body === 'object' && error.body) {
    switch ((error.body as { error?: string }).error) {
      case 'invalid_device_confirmation': return '确认码有误。请核对本机终端显示的确认码。';
      case 'request_unavailable': return '这次接入已处理或过期。先查看发起接入的终端，仅在确认已过期后重新接入。';
      case 'control_origin_required': return '请直接打开终端给出的 CDS 站点链接，再核对这台设备。';
      case 'access_update_pending': return '项目授权正在保存，请稍后重新核对。';
      case 'device_project_access_required': return '当前账号没有可接入的匹配项目。请核对登录账号与仓库，已有权限发生变化时请重新核对授权。';
      case 'device_account_mismatch': return '当前登录的 CDS 账号与接入命令指定的账号不同。请切换账号后重新打开此页。';
      case 'personal_device_login_required': return '当前登录为共享系统账号。请从头像菜单退出登录，切换到原项目的个人账号后重新打开此页。';
      case 'device_confirmation_changed': return '接入条件已变化。请让智能体核对设备是否已断开、项目是否仍开放协作，以及原连接关联的 Key。';
    }
  }
  return '暂时无法确认设备。请稍后重试。';
}

function isTemporaryFailure(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status < 400;
}

function checkedReview(value: Review): Review {
  if (![value?.accountId, value?.projectId, value?.repository].every(field => typeof field === 'string' && field)
      || (value.createProjectGrant !== undefined && value.createProjectGrant !== true)
      || (value.extendCollaboration !== undefined && (value.extendCollaboration !== true || !value.projectCollaboration || value.createProjectGrant))
      || (value.projectCollaboration !== undefined && value.projectCollaboration !== true)) throw new Error();
  return value;
}

const buttonStyle = 'min-h-[var(--cds-touch-min,3.25rem)] w-full text-base md:min-h-10 md:text-sm';

export function DeviceConnectPage(): JSX.Element {
  const [requestId] = useState(() => new URLSearchParams(window.location.search).get('request') ?? '');
  const validRequest = /^ic_[a-f0-9]{24}$/.test(requestId);
  const [local] = useState(() => new URLSearchParams(window.location.search).get('mode') === 'local');
  const loginUrl = '/login?redirect=' + encodeURIComponent('/connect-device?request=' + requestId + (local ? '&mode=local' : ''));
  const path = '/api/identity/connections/' + requestId + '/self-confirm';
  const [signedIn, setSignedIn] = useState<boolean | 'failed'>();
  const [loginAttempt, setLoginAttempt] = useState(0);
  const [uncertain, setUncertain] = useState(false);
  const submitting = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const [code, setCode] = useState('');
  const [review, setReview] = useState<Review>();
  const [choices, setChoices] = useState<ProjectChoices>();
  function receive(value: Review | ProjectChoices): void {
    if ('choices' in value) {
      if (!value.choices?.length) throw new Error('no eligible project');
      setChoices(value);
      return;
    }
    setReview(checkedReview(value));
    setChoices(undefined);
  }
  async function chooseProject(projectId: string): Promise<void> {
    if (busy || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setHint('');
    try {
      receive(await confirmDevice<Review>(path, { ...(local ? {} : { code }), projectId }));
    } catch (error) {
      setHint(recoveryHint(error));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const [reviewAttempt, setReviewAttempt] = useState(0);
  const [canRetryReview, setCanRetryReview] = useState(false);

  useEffect(() => {
    if (!validRequest) return;
    const controller = new AbortController();
    void fetch('/api/me', { credentials: 'same-origin', redirect: 'error', signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted) setSignedIn(response.ok ? true : response.status === 401 ? false : 'failed');
      })
      .catch(() => { if (!controller.signal.aborted) setSignedIn('failed'); });
    return () => controller.abort();
  }, [validRequest, loginAttempt]);

  useEffect(() => {
    if (review || done || uncertain) title.current?.focus();
  }, [review, done, uncertain]);

  useEffect(() => {
    if (!local || signedIn !== true) return;
    const controller = new AbortController();
    void confirmDevice<Review | ProjectChoices>(path, {}, controller.signal)
      .then(value => { if (!controller.signal.aborted) receive(value); })
      .catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) setSignedIn(false);
        else {
          setHint(recoveryHint(error));
          setCanRetryReview(isTemporaryFailure(error) || (error instanceof ApiError && error.status === 409));
        }
      });
    return () => controller.abort();
  }, [local, path, signedIn, reviewAttempt]);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!validRequest || signedIn !== true || submitting.current || done || uncertain
        || (!local && !/^[a-f0-9]{16}$/.test(code))) return;
    submitting.current = true;
    setBusy(true);
    setHint('');
    try {
      if (review) {
        const result = await confirmDevice<{ approved: true; callback?: string }>(path, {
          ...(local ? {} : { code }), approve: true, accountId: review.accountId, projectId: review.projectId,
          ...(review.createProjectGrant ? { createProjectGrant: true } : {}),
          ...(review.extendCollaboration ? { extendCollaboration: true } : {}),
          ...(review.projectCollaboration ? { projectCollaboration: true } : {}),
        });
        if (result.approved !== true || local !== Boolean(result.callback)) throw new Error();
        if (result.callback) {
          const callback = new URL(result.callback);
          if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || !callback.port
            || callback.username || callback.password || callback.pathname !== '/cds-device/callback') throw new Error();
          window.location.replace(callback.href);
          return;
        }
        setDone(true);
        setCode('');
      } else {
        receive(await confirmDevice<Review | ProjectChoices>(path, { code }));
      }
    } catch (error) {
      if (review && isTemporaryFailure(error)) {
        setCode('');
        setUncertain(true);
        return;
      }
      setReview(undefined);
      if (error instanceof ApiError && error.status === 401) {
        setCode('');
        setSignedIn(false);
      } else {
        setHint(recoveryHint(error));
        setCanRetryReview(local && error instanceof ApiError && error.status === 409);
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const action = review?.extendCollaboration ? '为原连接开通项目协作'
    : review?.projectCollaboration ? (review.createProjectGrant ? '授权项目协作并接入' : '确认接入项目协作')
    : review?.createProjectGrant ? '授权此项目预览并接入' : review ? '确认接入这台设备' : '核对接入信息';
  const incompleteCode = !/^[a-f0-9]{16}$/.test(code);
  const heading = done ? '已确认设备' : uncertain ? '接入结果待核对'
    : review?.projectCollaboration ? '确认项目协作范围'
    : review?.createProjectGrant ? '首次授权项目预览' : review ? '确认接入设备' : '接入 CDS 设备';

  return <main className="cds-auth-page cds-grain" style={{ height: '100dvh' }}>
    <div className="relative z-10 min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <section className="mx-auto flex min-h-full w-full max-w-lg items-center px-3 py-4 [overflow-wrap:anywhere] sm:px-6 sm:py-8">
        <div className="cds-auth-card min-w-0 space-y-4">
          <h1 tabIndex={-1} ref={title} className="cds-auth-title flex items-center gap-2 outline-none">
            {done ? <CheckCircle2 className="shrink-0 text-primary" aria-hidden /> : <Laptop className="shrink-0 text-primary" aria-hidden />}
            {heading}
          </h1>
          {!validRequest ? <p role="alert">请在发起接入的设备上运行 CDS 接入命令，再打开终端提供的完整链接。</p>
            : done ? <p role="status">请回到发起接入的终端，等待 Agent 保存并验证「{review?.projectName || review?.projectId}」的连接。无需转发 Key。</p>
            : uncertain ? <p role="alert">没有收到完整回执。请先查看原终端的连接状态，暂时不要重复确认或发起新申请。</p>
            : signedIn === undefined ? <p className="flex items-center gap-2" role="status"><Loader2 className="animate-spin" />正在检查 CDS 登录状态…</p>
            : signedIn === 'failed' ? <>
              <p role="alert">暂时无法检查登录状态，还未提交设备接入。</p>
              <Button className={buttonStyle} onClick={() => { setSignedIn(undefined); setLoginAttempt(v => v + 1); }}>重新检查</Button>
            </> : !signedIn ? <>
              <p>请用自己的 CDS 账号登录，再核对设备和项目。登录后会回到这一步。</p>
              <Button className={buttonStyle} asChild><a href={loginUrl}>登录 CDS</a></Button>
            </> : choices ? <div className="space-y-3">
              <p className="text-sm">同一仓库关联了多个项目。请选择这台设备要接入的项目。</p>
              <p className="break-all font-mono text-sm text-muted-foreground">{choices.repository}</p>
              {choices.choices.map(project => <Button key={project.id} type="button" variant="outline"
                disabled={busy} className="cds-touch-target h-auto w-full justify-start whitespace-normal break-all text-left"
                onClick={() => void chooseProject(project.id)}>{project.name} · {project.slug}</Button>)}
              {hint && <p role="alert">{hint}</p>}
            </div> : local && !review ? (hint ? <div className="space-y-3">
              <p role="alert">{hint}</p>
              {canRetryReview ? <Button className={buttonStyle} type="button" onClick={() => {
                setHint('');
                setCanRetryReview(false);
                setReviewAttempt(attempt => attempt + 1);
              }}>重新核对</Button> : null}
            </div> : <p className="flex items-center gap-2" role="status"><Loader2 className="animate-spin" />正在核对账号和项目权限…</p>)
            : <form key={review ? 'review' : 'code'} aria-busy={busy} onSubmit={event => void submit(event)} className="space-y-4">
              {review ? <>
                <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-base leading-6 md:text-sm">
                  <dt className="text-muted-foreground">设备</dt><dd className="font-semibold">{review.deviceLabel || '未提供名称'}</dd>
                  <dt className="text-muted-foreground">项目</dt><dd className="font-semibold">{review.projectName || review.projectId}
                    {review.projectName && review.projectName !== review.projectId && <span className="block text-sm text-muted-foreground">{review.projectId}</span>}
                  </dd>
                  <dt className="text-muted-foreground">账号</dt><dd>{review.accountName || review.accountId}</dd>
                  <dt className="text-muted-foreground">仓库</dt><dd className="break-all">{review.repository}</dd>
                </dl>
                <div className="space-y-2 text-sm leading-6">
                  <p className="rounded-lg bg-secondary px-3 py-2">{review.extendCollaboration
                    ? '保留原项目 Key。使用这条连接的所有工作区将一起获得以下权限，不会新增设备或 Key。'
                    : review.createProjectGrant
                    ? '首次为你的账号登记此项目的预览授权。这台设备可以查看日志、部署和停止预览，不获得系统管理员权限。'
                    : '沿用你在此项目的预览权限。不会新增其他项目或系统管理权限。'}
                    {review.projectCollaboration && <strong className="mt-1 block font-medium">包括本项目的设计、实施反馈、工程规划和验收，不含生产发布。</strong>}
                  </p>
                  <p className="text-muted-foreground">设备名称由发起方提供。请只确认本人发起的接入。同一设备的其他工作区可复用连接，可在个人设置的「我的设备」中断开。</p>
                </div>
              </> : <>
                <label className="block space-y-2 text-base">
                  <span className="font-medium">终端显示的 16 位确认码</span>
                  <input className="block min-h-[var(--cds-touch-min,3.25rem)] w-full rounded-md bg-secondary px-3 font-mono text-base"
                    value={code} onChange={event => { setCode(event.target.value.replace(/[\s-]/g, '').toLowerCase()); setHint(''); }}
                    aria-describedby="device-code-help" disabled={busy} autoComplete="off" autoCapitalize="none" spellCheck={false} required />
                </label>
                <p id="device-code-help" className="text-sm leading-6 text-muted-foreground">{code && incompleteCode
                  ? '请输入完整的 16 位确认码，只包含数字和字母 a 到 f。'
                  : '只输入本人发起的接入确认码。下一步将显示设备、账号和项目，核对后再决定是否接入。'}</p>
              </>}
              {hint ? <p role="alert" className="text-sm">{hint}</p> : null}
              <div className="grid justify-items-center gap-3">
                <Button data-mobile-primary-cta type="submit" className={buttonStyle} disabled={busy || (!review && incompleteCode)}>
                  {busy ? <><Loader2 className="animate-spin" />{review ? '正在确认…' : '正在核对…'}</> : action}
                </Button>
                {review && !local ? <Button type="button" className="cds-touch-target h-[2.35rem] px-3" variant="ghost" disabled={busy}
                  onClick={() => { setReview(undefined); setCode(''); setHint(''); }}>重新输入确认码</Button> : null}
              </div>
            </form>}
        </div>
      </section>
    </div>
  </main>;
}
