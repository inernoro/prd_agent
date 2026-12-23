import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SpeechRateBoost } from './SpeechRateBoost';
import { AlertTriangle, Clock, History, ShieldCheck } from 'lucide-react';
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

const DURATION_PRESETS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 15, label: '15 分钟' },
  { value: 30, label: '30 分钟' },
  { value: 60, label: '1 小时' },
  { value: 120, label: '2 小时' },
  { value: 240, label: '4 小时' },
  { value: 720, label: '12 小时' },
  { value: 1440, label: '24 小时' },
];

export function formatReliefDuration(minutes?: number | null): string {
  const safe = Math.max(1, Math.round(minutes || 15));
  if (safe % 60 === 0 && safe >= 60) {
    return `${safe / 60} 小时`;
  }
  return `${safe} 分钟`;
}

const reliefErrors: Record<string, string> = {
  RATE_RELIEF_FORBIDDEN: '需要当前租户的网关管理权限。',
  RATE_RELIEF_INVALID: '请核对放开范围、时长（5 分钟至 24 小时）及原因。',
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
  const [durationPreset, setDurationPreset] = useState<string>('15');
  const [customMinutes, setCustomMinutes] = useState<string>('45');
  const [reason, setReason] = useState('');
  const [showHistory, setShowHistory] = useState(false);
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
  const history = feed?.rateReliefHistory ?? [];
  const active = alerts.filter(row => row.kind === 'blocked' && row.restoresAt &&
    Date.parse(row.restoresAt) > now && !isCovered(row, reliefs));
  const targetMissing = alertId && !alerts.some(row => row.id === alertId);
  if (error && !feed) return <p role="status" className="lg-alert-inline-status">{error}</p>;
  if (!feed) return null;
  const speech = feed.canManageSpeechRate ? <SpeechRateBoost initiallyOpen={showSpeech} />
    : showSpeech ? <span role="status">请联系当前租户的网关管理员调整语音频率。</span> : null;
  if (!alerts.length && !reliefs.length && !history.length && !targetMissing && !notice) return <>{speech}</>;

  function choose(id: string, scope: RateRelief['scope']) {
    setNotice('');
    setDurationPreset('15');
    setCustomMinutes('45');
    setReason('临时恢复业务并观察请求量');
    setChoice({ id, scope });
  }

  const effectiveMinutes = durationPreset === 'custom'
    ? Math.min(1440, Math.max(5, Math.round(Number(customMinutes) || 15)))
    : Number(durationPreset) || 15;
  const effectiveDurationLabel = formatReliefDuration(effectiveMinutes);

  const tone = active.length > 0 ? 'warn' : reliefs.length > 0 ? 'active' : 'quiet';
  const summary = active.length ? '已限流 · ' + active.length + ' 条预警'
    : reliefs.length ? '限流已临时放开 · ' + reliefs.length + ' 项'
    : alerts.some(row => row.kind === 'blocked') ? '历史限流记录'
    : alerts.some(row => row.metric === 'request_rate_baseline') ? '调用量异常增长' : '请求预警';

  return (
    <>
      {speech}
      <details
        open={expanded}
        data-tone={tone}
        className="lg-consumption-alerts"
        onToggle={(event) => {
          setExpanded(event.currentTarget.open);
          if (!event.currentTarget.open) setChoice(undefined);
        }}
      >
        <summary className="lg-consumption-alerts-summary">
          {tone === 'active'
            ? <ShieldCheck size={15} aria-hidden="true" className="lg-alert-summary-icon" />
            : <AlertTriangle size={15} aria-hidden="true" className="lg-alert-summary-icon" />}
          <span aria-live="polite" className="lg-alert-summary-title">{summary}</span>
          {expanded && alerts.length > 0 ? (
            <span className="lg-alert-summary-meta">近 7 天 {alerts.length} 条</span>
          ) : null}
        </summary>

        {error && <p role="status" className="lg-alert-banner">{error}</p>}
        {notice && <p role="status" className="lg-alert-banner is-ok">{notice}</p>}
        {targetMissing && <p role="status" className="lg-alert-banner">通知中的预警已过期或当前账号不可见，以下仅列出可见记录。</p>}

        <div className="lg-alert-toolbar">
          <span className="lg-alert-caption">近 7 天频率预警 · 动态增长仅提示异常，不修改现有限额</span>
          {feed.canManageRateRelief && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setShowHistory(v => !v)}
              data-testid="toggle-relief-history"
            >
              <History size={13} aria-hidden="true" />
              {showHistory ? '收起放开记录' : `放开记录${history.length ? ` (${history.length})` : ''}`}
            </Button>
          )}
        </div>

        <div className="lg-alert-scroll" ref={scroll}>
          {reliefs.map(({ id, scope, appCallerCode, durationMinutes, actorUsername, expiresAt, reason: reliefReason }) => (
            <div className="lg-relief-active" key={id ?? scope + ':' + appCallerCode}>
              <div className="lg-relief-active-main">
                <span className="lg-alert-badge is-active">临时放开中</span>
                <strong>{scope === 'tenant' ? '全系统（当前租户）' : appCallerCode}</strong>
                {durationMinutes ? <span className="lg-alert-metric-pill">{formatReliefDuration(durationMinutes)}</span> : null}
                <span className="lg-alert-meta">
                  {localTime(expiresAt)} 自动恢复限流
                  {actorUsername ? ` · ${actorUsername}` : ''}
                  {reliefReason ? ` · ${reliefReason}` : ''}
                </span>
              </div>
              {feed.canManageRateRelief && id && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void update(() => restoreRateLimit(id), '已提前恢复限流，本次操作已记入放开记录。')}
                >
                  提前恢复限流
                </Button>
              )}
            </div>
          ))}

          {feed.canManageRateRelief && showHistory && (
            <div className="lg-relief-history" data-testid="rate-relief-history">
              <div className="lg-relief-history-head">
                <span>最近放开与恢复记录（保留 30 天审计台账）</span>
              </div>
              {history.length === 0 ? (
                <div className="lg-relief-history-empty">暂无历史放开操作记录。每次临时放开与提前恢复都会自动留档。</div>
              ) : (
                history.map((entry) => {
                  const isRestore = entry.action === 'rate_relief.restore';
                  return (
                    <div key={entry.id} className="lg-relief-history-row">
                      <span className={`lg-alert-badge ${isRestore ? 'is-neutral' : 'is-active'}`}>
                        {isRestore ? '提前恢复' : `放开 ${formatReliefDuration(entry.durationMinutes)}`}
                      </span>
                      <strong className="lg-relief-history-target">
                        {entry.scope === 'tenant' ? '全系统（当前租户）' : (entry.appCallerCode || '当前租户')}
                      </strong>
                      {entry.reason ? <span className="lg-relief-history-reason">{entry.reason}</span> : null}
                      <span className="lg-relief-history-meta tabular">
                        {entry.actorUsername ? `${entry.actorUsername} · ` : ''}
                        {entry.createdAt ? localTime(entry.createdAt) : ''}
                        {!isRestore && entry.expiresAt ? ` 至 ${localTime(entry.expiresAt)}` : ''}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          )}

          <ul>
            {alerts.map((alert) => {
              const isBlocked = alert.kind === 'blocked';
              const isBaseline = alert.metric === 'request_rate_baseline';
              const recovered = Boolean(alert.restoresAt && Date.parse(alert.restoresAt) <= now);
              const covered = isCovered(alert, reliefs);
              const badgeTone = isBlocked
                ? (recovered || covered ? 'is-neutral' : 'is-warn')
                : isBaseline
                  ? 'is-active'
                  : 'is-amber';
              const badgeLabel = isBlocked ? '已拦截' : isBaseline ? '动态增长' : '接近上限';
              const windowUnit = alert.windowSeconds === 86400 ? '每日' : alert.windowSeconds === 3600 ? '每小时' : '每分钟';
              const canShowReliefButtons = alert.scope !== 'speech-user'
                && isBlocked
                && Boolean(alert.restoresAt)
                && Boolean(feed.canManageRateRelief)
                && !reliefs.some(row => row.scope === 'tenant');

              return (
                <li key={alert.id} className={alert.id === alertId ? 'lg-alert-target' : ''}>
                  <div className="lg-alert-row-top">
                    <div className="lg-alert-row-primary">
                      {alert.id === alertId && <span className="lg-alert-badge is-active">来自通知</span>}
                      <span className={`lg-alert-badge ${badgeTone}`}>{badgeLabel}</span>
                      <strong className="lg-alert-caller" title={alert.appCallerCode}>
                        {alert.scope === 'speech-user' ? '个人语音 · ' : ''}
                        {alert.scope === 'tenant' ? '租户合计' : (alert.appCallerTitle || alert.appCallerCode)}
                      </strong>
                      <span className="lg-alert-metric-pill tabular">
                        {windowUnit} {alert.count} / {alert.limit}
                        {isBaseline ? '（动态触发线）' : ''}
                      </span>
                      {isBaseline ? (
                        <span className="lg-alert-meta">
                          历史均值 {alert.baselineAverage ?? '未知'}，{alert.baselineSamples ?? 0} 个已结束窗口
                        </span>
                      ) : null}
                    </div>

                    <div className="lg-alert-row-meta tabular">
                      <span title={alert.origin === 'automatic' ? undefined : '一般基线与自动基线独立；共享限额汇总全部调用。'}>
                        {alert.origin === 'automatic' ? '后台自动任务' : '一般调用'}
                      </span>
                      <span>· {fmtDate(alert.windowStart)}</span>
                      {alert.sourceDeployment ? <span title="触发来源部署标签">· 来源 {alert.sourceDeployment}</span> : null}
                      {alert.owner ? <span>· 负责人 {alert.owner}</span> : null}
                    </div>
                  </div>

                  <div className="lg-alert-row-bottom">
                    {isBlocked && alert.restoresAt && (
                      <AlertResolution
                        alert={alert}
                        restoresAt={alert.restoresAt}
                        now={now}
                        refresh={() => setRevision(value => value + 1)}
                      />
                    )}

                    {alert.id === alertId && active.includes(alert) && !feed.canManageRateRelief && (
                      <span className="lg-alert-meta">需要临时放开时，请联系当前租户的网关管理员。</span>
                    )}
                    {alert.scope === 'speech-user' && feed.canManageSpeechRate && (
                      <span className="lg-alert-meta">可在上方「语音临时扩容」按账号调整频率。</span>
                    )}

                    {canShowReliefButtons && (
                      <div className="lg-relief-controls">
                        {alert.scope === 'app-caller' && alert.appCallerCode && !covered && (
                          <Button size="sm" disabled={busy} onClick={() => choose(alert.id, 'app-caller')}>
                            放开此调用方
                          </Button>
                        )}
                        <Button size="sm" disabled={busy} onClick={() => choose(alert.id, 'tenant')}>
                          放开全系统
                        </Button>
                      </div>
                    )}
                  </div>

                  {canShowReliefButtons && choice?.id === alert.id && (choice.scope === 'tenant' || !covered) && (
                    <form
                      ref={form}
                      className="lg-relief-form"
                      onSubmit={event => {
                        event.preventDefault();
                        const scope = choice.scope;
                        const mins = effectiveMinutes;
                        const label = formatReliefDuration(mins);
                        void update(
                          () => grantRateRelief(alert.id, scope, reason.trim(), mins),
                          `已临时放开 ${label}（记录已保留），原被拦截请求不会自动重发。`,
                        );
                      }}
                    >
                      <div className="lg-relief-form-header">
                        <strong>
                          {choice.scope === 'tenant'
                            ? '放开范围：当前租户全部调用方与租户总量'
                            : `放开范围：${alert.appCallerCode}（仍受租户总量限制）`}
                        </strong>
                        <span className="lg-alert-meta">预算、鉴权与上游配额继续生效；操作自动留存记录</span>
                      </div>

                      <div className="lg-relief-form-fields">
                        <label className="lg-relief-duration-field">
                          <span><Clock size={13} aria-hidden="true" /> 放开时长</span>
                          <select
                            aria-label="放开时长"
                            value={durationPreset}
                            disabled={busy}
                            onChange={e => setDurationPreset(e.target.value)}
                          >
                            {DURATION_PRESETS.map(opt => (
                              <option key={opt.value} value={String(opt.value)}>{opt.label}</option>
                            ))}
                            <option value="custom">自定义分钟…</option>
                          </select>
                        </label>

                        {durationPreset === 'custom' && (
                          <label className="lg-relief-custom-mins">
                            <span>分钟数</span>
                            <input
                              type="number"
                              aria-label="自定义放开分钟数"
                              min={5}
                              max={1440}
                              required
                              disabled={busy}
                              value={customMinutes}
                              onChange={e => setCustomMinutes(e.target.value)}
                            />
                          </label>
                        )}

                        <label className="lg-relief-reason-field">
                          <span>操作原因</span>
                          <input
                            required
                            maxLength={200}
                            disabled={busy}
                            placeholder="说明临时放开原因，便于团队审计留存"
                            value={reason}
                            onChange={e => setReason(e.target.value)}
                          />
                        </label>

                        <div className="lg-relief-form-actions">
                          <Button type="submit" size="sm" variant="primary" disabled={busy || !reason.trim()}>
                            {choice.scope === 'tenant'
                              ? `确认放开当前租户 ${effectiveDurationLabel}`
                              : `确认放开 ${effectiveDurationLabel}`}
                          </Button>
                          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setChoice(undefined)}>
                            取消
                          </Button>
                        </div>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </details>
    </>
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
  ].filter(Boolean).join('；');

  return (
    <div className="lg-alert-resolution">
      <span className="lg-alert-recovery-note">
        <strong>{recovered ? '额度已恢复' : '不操作'}</strong>
        {' · '}
        {recovered
          ? `${localTime(restoresAt)} 窗口已结束`
          : `${localTime(restoresAt)} 自动恢复本窗口额度`}
      </span>

      {retryResult && <span role="status" className="lg-alert-meta">补跑：{retryResult}</span>}

      {quota && (
        <span role="status" className="lg-alert-meta">
          临时额度 · {quotaState} · +{quota.units} 次 · {localTime(quota.expiresAt)} 到期
          {quota.state === 'approved' ? `（已用 ${quota.used} 次）` : ''}
          {quota.reason ? ` · ${quota.reason}` : ''}
        </span>
      )}

      {showActions && (
        <div className="lg-alert-resolution-actions">
          {retry?.available ? (
            <Button size="sm" disabled={busy !== null} onClick={() => void apply({ action: 'retry' })}>
              {busy === 'retry' ? '登记中…' : `${recovered ? '补跑未完成项' : '恢复后补跑'}（${retry.available} 个批次）`}
            </Button>
          ) : null}
          {!recovered && !quota && !quotaForm && (
            <Button size="sm" disabled={busy !== null} onClick={() => setQuotaForm(true)}>
              申请临时额度
            </Button>
          )}
          {quotaPending && alert.canDecideQuota && (
            <>
              <Button size="sm" variant="primary" disabled={busy !== null} onClick={() => void apply({ action: 'approve-quota' })}>
                批准本窗口额度
              </Button>
              <Button size="sm" disabled={busy !== null} onClick={() => void apply({ action: 'deny-quota' })}>
                拒绝申请
              </Button>
            </>
          )}
        </div>
      )}

      {quotaForm && !recovered && !quota && (
        <form onSubmit={requestQuota} className="lg-alert-quota-form">
          <label>
            额外次数
            <input
              type="number"
              min={1}
              max={alert.limit}
              required
              value={units}
              onChange={event => setUnits(event.target.value)}
            />
          </label>
          <label>
            申请理由
            <input
              required
              maxLength={300}
              value={reason}
              onChange={event => setReason(event.target.value)}
            />
          </label>
          <Button size="sm" type="submit" variant="primary" disabled={busy !== null || !reason.trim()}>
            {busy === 'request-quota' ? '提交中…' : '提交申请'}
          </Button>
          <Button size="sm" type="button" variant="ghost" disabled={busy !== null} onClick={() => setQuotaForm(false)}>
            取消
          </Button>
        </form>
      )}

      {message && <span role="status" className="lg-alert-meta">{message}</span>}
    </div>
  );
}
