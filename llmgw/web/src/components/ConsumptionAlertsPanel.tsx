import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SpeechRateBoost } from './SpeechRateBoost';
import { AlertTriangle } from 'lucide-react';
import { getConsumptionAlerts, grantRateRelief, restoreRateLimit, resolveConsumptionAlert } from '@/lib/api';
import type { ConsumptionAlert, ConsumptionAlertAction, ConsumptionAlertFeed, RateRelief } from '@/lib/types';
import { fmtDate } from '@/lib/logsHelpers';
import { Button } from './ui';

const resolutionErrors: Record<string, string> = {
  RESOLUTION_FORBIDDEN: '当前账号无法执行此处理，请联系调用方负责人或网关管理员。',
  ALERT_RETRY_NOT_LINKED: '此预警没有可关联的批次，请从原业务入口补跑未完成项。',
  QUOTA_WINDOW_ENDED: '限流窗口已结束，请核对当前批次。',
  QUOTA_REQUEST_CHANGED: '临时额度已处理或到期，请查看最新结果。',
  QUOTA_INPUT_INVALID: '请核对额外次数和申请理由后再提交。',
};

const localTime = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });

const reliefErrors: Record<string, string> = {
  RATE_RELIEF_FORBIDDEN: '需要当前租户的网关管理权限。',
  RATE_RELIEF_INVALID: '请检查放开范围及原因。',
  ALERT_NOT_FOUND: '这条预警已过期或不可见。',
  RATE_RELIEF_UNAVAILABLE: '这条预警不支持所选范围。',
  RATE_RELIEF_ACTIVE: '该范围已临时放开，请核对到期时间。',
  RATE_RELIEF_INACTIVE: '该操作已经结束，请核对最新状态。',
};

function isCovered(alert: ConsumptionAlert, reliefs: RateRelief[]) {
  return reliefs.some(item => item.scope === 'tenant' ||
    (alert.scope === 'app-caller' && item.appCallerCode?.trim().toUpperCase() === alert.appCallerCode?.trim().toUpperCase()));
}

export function ConsumptionAlertsPanel({ refreshToken, alertId, showSpeech }: { refreshToken: number; alertId?: string; showSpeech?: boolean }) {
  const [feed, setFeed] = useState<ConsumptionAlertFeed>();
  const scroll = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [choice, setChoice] = useState<{ id: string; scope: RateRelief['scope'] }>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(!!alertId);
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const result = await getConsumptionAlerts(alertId);
        if (!active) return;
        if (result.success && result.data) {
          setFeed(result.data);
          setError(null);
        } else {
          setError('请求预警暂时无法更新，请刷新请求记录。');
        }
      } catch {
        if (active) setError('请求预警暂时无法更新，请刷新请求记录。');
      } finally {
        if (active) {
          setNow(Date.now());
          timer = setTimeout(load, expanded ? 12_000 : 30_000);
        }
      }
    }
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [refreshToken, revision, expanded, alertId]);

  useEffect(() => {
    if (choice) form.current?.scrollIntoView?.({ block: 'nearest' });
  }, [choice]);

  async function update(run: () => Promise<{ success: boolean; error?: { code?: string } | null }>, message: string) {
    setBusy(true);
    setNotice('');
    try {
      const result = await run();
      if (result.success) {
        setChoice(undefined);
        setNotice(message);
      } else {
        setNotice(reliefErrors[result.error?.code ?? ''] ?? '操作未确认，请刷新后核对。');
      }
    } catch {
      setNotice('网络异常，请先核对最新状态。');
    } finally {
      if (scroll.current) scroll.current.scrollTop = 0;
      setBusy(false);
      setRevision(value => value + 1);
    }
  }

  const alerts = feed?.items ?? [];
  const reliefs = (feed?.rateReliefs ?? []).filter(row => Date.parse(row.expiresAt) > now);
  const active = alerts.filter(row => row.kind === 'blocked' && row.restoresAt &&
    Date.parse(row.restoresAt) > now && !isCovered(row, reliefs));
  const targetMissing = alertId && !alerts.some(row => row.id === alertId);
  if (error && !feed) return <p role="status" style={{ color: 'var(--text-muted)', margin: 0 }}>{error}</p>;
  if (!feed) return null;
  const speech = feed.canManageSpeechRate ? <SpeechRateBoost initiallyOpen={showSpeech} />
    : showSpeech ? <span role="status">请联系当前租户的网关管理员调整语音频率。</span> : null;
  if (!alerts.length && !reliefs.length && !targetMissing && !notice) return <>{speech}</>;

  function choose(id: string, scope: RateRelief['scope']) {
    setNotice('');
    setReason('临时恢复业务并观察请求量');
    setChoice({ id, scope });
  }

  const summary = active.length ? '已限流 · ' + active.length + ' 条预警'
    : reliefs.length ? '限流已临时放开 · ' + reliefs.length + ' 项'
    : alerts.some(row => row.kind === 'blocked') ? '历史限流记录'
    : alerts.some(row => row.metric === 'request_rate_baseline') ? '调用量异常增长' : '请求预警';
  return (
    <>{speech}<details open={expanded} className="lg-consumption-alerts" onToggle={(event) => {
      setExpanded(event.currentTarget.open);
      if (!event.currentTarget.open) setChoice(undefined);
    }}
      style={{ minWidth: 0, maxWidth: '100%', flexShrink: 0, border: '1px solid var(--warn)', borderRadius: 8, padding: '8px 12px' }}>
      <summary style={{ cursor: 'pointer', color: 'var(--warn-text)' }}>
        <AlertTriangle size={15} aria-hidden="true" style={{ verticalAlign: 'middle', marginRight: 8 }} />
        <span aria-live="polite">{summary}</span>
      </summary>
      {error && <p role="status">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {targetMissing && <p role="status">通知中的预警已过期或当前账号不可见。以下仅列出可见记录。</p>}
      <div className="lg-alert-scroll" ref={scroll}>
        {reliefs.map(({ id, scope, appCallerCode, expiresAt, reason }) => (
          <div className="lg-relief-active" key={id ?? scope + ":" + appCallerCode}>
            <strong>{scope === 'tenant' ? '全系统（当前租户）' : appCallerCode} · 已临时放开</strong>
            <span>{localTime(expiresAt)} 自动恢复限流{reason && ' · ' + reason}</span>
            {feed.canManageRateRelief && id && <Button size="sm" disabled={busy}
              onClick={() => void update(() => restoreRateLimit(id), '已结束本次放开。其他放开记录仍按各自范围生效。')}>提前恢复限流</Button>}
          </div>
        ))}
        <p>最近 7 天的请求预警。动态增长仅提示异常，不修改现有限额。放开前请检查近期发布和异常重试。</p>
        <ul>
        {alerts.map((alert) => (
          <li key={alert.id} className={alert.id === alertId ? 'lg-alert-target' : ''}>
            {alert.id === alertId && <strong>来自通知 · </strong>}
            <strong>{alert.kind === 'blocked' ? '已拦截' : alert.metric === 'request_rate_baseline' ? '动态增长' : '接近上限'}</strong>{' · '}
            {alert.scope === 'speech-user' && '个人语音 · '}
            {alert.scope === 'tenant' ? '租户合计' : <span title={alert.appCallerCode}>{alert.appCallerTitle || alert.appCallerCode}</span>}{' · '}
            <span title={alert.origin === 'automatic' ? undefined : '一般基线与自动基线独立；已明确配置的共享限额仍汇总全部调用。'}>
              {alert.origin === 'automatic' ? '后台自动任务' : '一般调用'}
            </span>{' · '}
            {alert.windowSeconds === 86400 ? '每日' : alert.windowSeconds === 3600 ? '每小时' : '每分钟'}{' '}
            {alert.count} / {alert.limit}{alert.metric === 'request_rate_baseline' ? '（动态触发线）' : ''}{' · '}{fmtDate(alert.windowStart)}
            {alert.metric === 'request_rate_baseline' ? <span> · 历史均值 {alert.baselineAverage ?? '未知'}，{alert.baselineSamples ?? 0} 个已结束窗口</span> : null}
            {alert.sourceDeployment ? <span title="触发此预警的来源标签；计数合并了全部实例与版本。" style={{ color: 'var(--text-muted)' }}> · 来源 {alert.sourceDeployment}</span> : null}
            {alert.owner && <span> · 负责人 {alert.owner}</span>}
            {alert.kind === 'blocked' && alert.restoresAt && (
              <AlertResolution alert={alert} restoresAt={alert.restoresAt} now={now} refresh={() => setRevision(value => value + 1)} />
            )}
            {alert.id === alertId && active.includes(alert) && !feed.canManageRateRelief &&
              <div>需要临时放开时，请联系当前租户的网关管理员。</div>}
            {alert.scope === 'speech-user' && feed.canManageSpeechRate && <div>可在上方「语音临时扩容」按账号调整频率。</div>}
            {alert.scope !== 'speech-user' && alert.kind === 'blocked' && alert.restoresAt && feed.canManageRateRelief && !reliefs.some(row => row.scope === 'tenant') && (
              <div className="lg-relief-controls">
                {alert.scope === 'app-caller' && alert.appCallerCode && !isCovered(alert, reliefs) &&
                  <Button size="sm" disabled={busy} onClick={() => choose(alert.id, 'app-caller')}>放开此调用方</Button>}
                <Button size="sm" disabled={busy} onClick={() => choose(alert.id, 'tenant')}>放开全系统</Button>
                {choice?.id === alert.id && (choice.scope === 'tenant' || !isCovered(alert, reliefs)) && (
                  <form ref={form} onSubmit={event => {
                    event.preventDefault();
                    const scope = choice.scope;
                    void update(() => grantRateRelief(alert.id, scope, reason.trim()), '已临时放开 15 分钟，未自动重试已拦截的请求。');
                  }}>
                    <strong>{choice.scope === 'tenant' ? '当前租户的所有调用方和租户总量' :
                      alert.appCallerCode + ' 的所有请求类型（仍受租户总量限制）'}</strong>
                    <span>暂停请求频率限制 15 分钟，可能增加费用。预算、鉴权、密钥和上游限制继续生效。</span>
                    <label>操作原因 <input required maxLength={200} value={reason} onChange={e => setReason(e.target.value)} /></label>
                    <Button type="submit" size="sm" variant="primary" disabled={busy || !reason.trim()}>
                      {choice.scope === 'tenant' ? '确认放开当前租户 15 分钟' : '确认放开 15 分钟'}
                    </Button>
                    <Button type="button" size="sm" disabled={busy} onClick={() => setChoice(undefined)}>取消</Button>
                  </form>
                )}
              </div>
            )}
          </li>
        ))}
        </ul>
      </div>
    </details></>
  );
}

function AlertResolution({ alert, restoresAt, now, refresh }: {
  alert: ConsumptionAlert;
  restoresAt: string;
  now: number;
  refresh: () => void;
}) {
  const [quotaForm, setQuotaForm] = useState(false);
  const [units, setUnits] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<ConsumptionAlertAction['action'] | null>(null);
  const [message, setMessage] = useState('');
  const { retry, quota } = alert;
  const recovered = Date.parse(restoresAt) <= now;
  const quotaPending = quota?.state === 'pending' && !recovered;
  const quotaState = quota?.state === 'approved' ? (recovered ? '已到期' : '已生效')
    : quota?.state === 'denied' ? '未批准' : quotaPending ? '待审批' : '已到期';

  async function apply(action: ConsumptionAlertAction) {
    setBusy(action.action);
    setMessage('');
    try {
      const result = await resolveConsumptionAlert(alert.id, action);
      if (!result.success) {
        setMessage(resolutionErrors[result.error?.code ?? ''] ?? '未能确认处理结果，请查看最新状态后再操作。');
      } else {
        setQuotaForm(false);
        setMessage('处理已记录。');
      }
    } catch {
      setMessage('未能确认处理结果，请查看最新状态后再操作。');
    } finally {
      setBusy(null);
      refresh();
    }
  }

  function requestQuota(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void apply({ action: 'request-quota', units: Number(units), reason: reason.trim() });
  }

  const showActions = alert.canRequestResolution;
  const retryResult = [
    retry?.queued ? `${retry.queued} 个批次已安排，等待调用方回执` : '',
    retry?.running ? `${retry.running} 个批次已由调用方领取，正在补跑` : '',
    retry?.completed ? `${retry.completed} 个批次已完成，共补跑 ${retry.completedCount} 项` : '',
    retry?.failed ? `${retry.failed} 个批次补跑失败，请到原业务入口核对` : '',
    retry?.expired ? `${retry.expired} 个批次已超过补跑期限` : '',
  ].filter(Boolean).join('。');

  return (
    <div style={{ display: 'grid', gap: 6, margin: '6px 0 12px', color: 'var(--text-secondary)' }}>
      <div>
        <strong>{recovered ? '额度已恢复' : '不操作'}</strong>
        {' · '}{localTime(restoresAt)}{recovered ? ' 已结束本次限流窗口。' : ' 自动恢复本窗口额度。'}
        {' '}被拦截的请求保留原结果，有需要可补跑未完成项。
      </div>
      {retryResult && <div role="status">补跑 · {retryResult}。</div>}
      {!retry && showActions && <div>这条预警未关联可补跑的批次，可从原业务入口处理未完成项。</div>}
      {quota && (
        <div role="status">
          临时额度 · {quotaState} · +{quota.units} 次 · {localTime(quota.expiresAt)} 到期
          {quota.state === 'approved' && ` · 已使用 ${quota.used} 次`}
          {quota.reason && <div>{quota.reason}</div>}
        </div>
      )}
      {showActions && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          {retry?.available ? <Button size="sm" disabled={busy !== null} onClick={() => void apply({ action: 'retry' })}>
            {busy === 'retry' ? '登记中…' : `${recovered ? '补跑未完成项' : '恢复后补跑'}（${retry.available} 个批次）`}
          </Button> : null}
          {!recovered && !quota && !quotaForm && <Button size="sm" disabled={busy !== null} onClick={() => setQuotaForm(true)}>申请临时额度</Button>}
          {quotaPending && alert.canDecideQuota && <>
            <Button size="sm" variant="primary" disabled={busy !== null} onClick={() => void apply({ action: 'approve-quota' })}>批准本窗口额度</Button>
            <Button size="sm" disabled={busy !== null} onClick={() => void apply({ action: 'deny-quota' })}>拒绝申请</Button>
          </>}
        </div>
      )}
      {quotaForm && !recovered && !quota && (
        <form onSubmit={requestQuota} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <label>额外次数 <input type="number" min={1} max={alert.limit} required value={units} onChange={event => setUnits(event.target.value)} style={{ maxWidth: 85 }} /></label>
          <label>申请理由 <input required maxLength={300} value={reason} onChange={event => setReason(event.target.value)} /></label>
          <Button size="sm" type="submit" variant="primary" disabled={busy !== null || !reason.trim()}>
            {busy === 'request-quota' ? '提交中…' : '提交申请'}
          </Button>
          <Button size="sm" type="button" disabled={busy !== null} onClick={() => setQuotaForm(false)}>取消</Button>
        </form>
      )}
      {message && <div role="status">{message}</div>}
    </div>
  );
}
