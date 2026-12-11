import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';

type Review = { accountId: string; accountName: string; projectId: string; projectName: string; repository: string };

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
      case 'request_unavailable': return '这次设备申请已处理或过期。请在终端重跑接入命令。';
      case 'device_project_access_required': return '当前账号没有唯一可接入的项目。请核对登录账号和仓库，或联系管理员检查项目授权。';
      case 'device_account_mismatch': return '当前登录的 CDS 账号与接入命令指定的账号不同。请切换账号后重新打开此页。';
      case 'device_confirmation_changed': return '账号或项目已变化。请重新核对这台设备。';
    }
  }
  return '暂时无法确认设备。请稍后重试。';
}

function isTemporaryFailure(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500;
}

export function DeviceConnectPage(): JSX.Element {
  const [requestId] = useState(() => new URLSearchParams(window.location.search).get('request') ?? '');
  const validRequest = /^ic_[a-f0-9]{24}$/.test(requestId);
  const [local] = useState(() => new URLSearchParams(window.location.search).get('mode') === 'local');
  const loginUrl = '/login?redirect=' + encodeURIComponent('/connect-device?request=' + requestId + (local ? '&mode=local' : ''));
  const path = '/api/identity/connections/' + requestId + '/self-confirm';
  const [signedIn, setSignedIn] = useState<boolean>();
  const [code, setCode] = useState('');
  const [review, setReview] = useState<Review>();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const [reviewAttempt, setReviewAttempt] = useState(0);
  const [canRetryReview, setCanRetryReview] = useState(false);

  useEffect(() => {
    if (!validRequest) return;
    let active = true;
    void fetch('/api/me', { credentials: 'same-origin', redirect: 'error' })
      .then(response => { if (active) setSignedIn(response.ok); })
      .catch(() => { if (active) setSignedIn(false); });
    return () => { active = false; };
  }, [validRequest]);

  useEffect(() => {
    if (!local || !signedIn) return;
    const controller = new AbortController();
    void confirmDevice<Review>(path, {}, controller.signal)
      .then(value => { if (!controller.signal.aborted) setReview(value); })
      .catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) setSignedIn(false);
        else {
          setHint(recoveryHint(error));
          setCanRetryReview(isTemporaryFailure(error));
        }
      });
    return () => controller.abort();
  }, [local, path, signedIn, reviewAttempt]);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setHint('');
    try {
      if (review) {
        const result = await confirmDevice<{ callback?: string }>(path, {
          ...(local ? {} : { code }), approve: true, accountId: review.accountId, projectId: review.projectId,
        });
        if (result.callback) {
          window.location.replace(result.callback);
          return;
        }
        setDone(true);
        setCode('');
      } else {
        setReview(await confirmDevice<Review>(path, { code }));
      }
    } catch (error) {
      if (!local || !isTemporaryFailure(error)) setReview(undefined);
      if (error instanceof ApiError && error.status === 401) {
        setCode('');
        setSignedIn(false);
      } else setHint(recoveryHint(error));
    } finally {
      setBusy(false);
    }
  }

  return <main className="cds-auth-page cds-grain">
    <section className="mx-auto flex min-h-screen max-w-lg items-center px-6">
      <div className="cds-auth-card w-full space-y-4">
        <h1 className="cds-auth-title">接入 CDS 设备</h1>
        {!validRequest ? <p>请在本机运行 CDS 接入命令，然后打开终端提供的链接。</p>
          : done ? <p role="status">设备已确认。返回终端，接入命令会保存并验证项目连接。</p>
          : signedIn === undefined ? <p role="status">正在检查 CDS 登录状态。</p>
          : !signedIn ? <Button asChild><a href={loginUrl}>登录 CDS</a></Button>
          : local && !review ? (hint ? <div className="space-y-3">
            <p role="alert">{hint}</p>
            {canRetryReview ? <Button type="button" onClick={() => {
              setHint('');
              setCanRetryReview(false);
              setReviewAttempt(attempt => attempt + 1);
            }}>重试核对</Button> : null}
          </div> : <p role="status">正在核对账号和项目权限。</p>)
          : <form onSubmit={(event) => { void submit(event); }} className="space-y-4">
            {review ? <dl className="space-y-2 text-sm">
              <div><dt className="text-muted-foreground">当前 CDS 账号</dt><dd>{review.accountName}</dd></div>
              <div><dt className="text-muted-foreground">接入项目</dt><dd>{review.projectName}</dd></div>
              <div><dt className="text-muted-foreground">仓库</dt><dd className="break-all">{review.repository}</dd></div>
            </dl> : <label className="block space-y-1 text-sm">
              <span>本机终端显示的确认码</span>
              <input className="block min-h-11 w-full rounded-md border border-border bg-background px-3 font-mono"
                value={code} onChange={event => setCode(event.target.value.trim().toLowerCase())}
                autoComplete="off" spellCheck={false} maxLength={16} required />
            </label>}
            <p className="text-sm text-muted-foreground">只确认你刚刚在自己设备的终端发起的请求。</p>
            {hint ? <p role="alert" className="text-sm">{hint}</p> : null}
            <div className="flex gap-2">
              <Button type="submit" disabled={busy || (!review && !/^[a-f0-9]{16}$/.test(code))}>
                {busy ? '正在处理' : local ? '确认接入' : review ? '确认这台设备' : '核对接入信息'}
              </Button>
              {review && !local ? <Button type="button" variant="outline" disabled={busy} onClick={() => { setReview(undefined); setCode(''); }}>返回</Button> : null}
            </div>
          </form>}
      </div>
    </section>
  </main>;
}
