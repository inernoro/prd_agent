import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Bell, BellRing, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui';
import * as api from '@/lib/api';
import { buildLogListHref } from '@/lib/logNavigation';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import type { SpendAlert, SpendOverview, SpendTotal } from '@/lib/types';
import './CalendarSpend.css';

const SPEND_FRESH_MS = 25_000;
const SPEND_STALE_MS = 5 * 60_000;

function resolveSpendCacheKey(): string | null {
  const storedTenant = typeof api.getStoredTenant === 'function' ? api.getStoredTenant() : null;
  if (!storedTenant?.id) return null;
  const storedUser = typeof api.getStoredUser === 'function' ? api.getStoredUser() : null;
  return JSON.stringify([
    'calendar-spend',
    storedTenant.id,
    storedTenant.role ?? '',
    storedUser?.username ?? '',
  ]);
}

function displayAmount(value: number | null, symbol = '$', compact = false) {
  if (value == null) return '待核算';
  if (value > 0 && value < 0.01) return '< ' + symbol + '0.01';
  const options: Intl.NumberFormatOptions = compact && Math.abs(value) >= 1000
    ? { notation: 'compact', maximumFractionDigits: 1 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return symbol + value.toLocaleString('en-US', options);
}

function periodAmount(total: SpendTotal, compact = false) {
  if (total.requests > 0 && total.requests === total.noUsage) return compact ? '用量缺失' : '无可计费用量';
  const yuanOnly = total.usd == null && total.cny != null;
  const yuanEstimated = (total.cnyPriced ?? 0) - (total.cnyReported ?? 0);
  const estimates = yuanOnly ? yuanEstimated : total.priced - total.reported - yuanEstimated;
  const amount = yuanOnly ? displayAmount(total.cny!, '¥', compact) : displayAmount(total.usd, '$', compact);
  return estimates > 0 ? (compact ? '≈' : '≈ ') + amount : amount;
}

function separateYuan(total: SpendTotal) {
  if (total.cny == null || total.usd == null) return null;
  return ((total.cnyPriced ?? 0) > (total.cnyReported ?? 0) ? '≈ ' : '') + displayAmount(total.cny, '¥');
}

function EntryAmount({ label, total }: { label: string; total: SpendTotal }) {
  const yuan = separateYuan(total);
  return <span>{label} <strong>{periodAmount(total)}{yuan ? <em> · {yuan}</em> : null}</strong>
    <strong className="lg-spend-short">{periodAmount(total, true)}</strong></span>;
}

function Period({ label, total, asOf, canReadLogs }: {
  label: string; total: SpendTotal; asOf: string; canReadLogs: boolean;
}) {
  const from = new Date(total.from + 'T00:00:00+08:00').toISOString();
  const title = [total.reported + ' 条上游金额', (total.priced - total.reported) + ' 条估算',
    '其中 ' + total.reference + ' 条按公开价补算', total.noUsage + ' 条无用量'].join(' · ');
  const amount = periodAmount(total);
  const yuan = separateYuan(total);
  return (
    <div title={title}>
      <dt>{label}消费 <span>{total.from.slice(5).replace('-', '/')} 起</span></dt>
      <dd>
        {canReadLogs && total.requests > 0
          ? <Link to={buildLogListHref({ source: 'overview', from, to: asOf, group: 'none' })}
              aria-label={label + '消费 ' + amount + (yuan ? '，另计 ' + yuan : '') + '，查看请求记录'}>{amount}<ArrowUpRight size={15} aria-hidden /></Link>
          : amount}
        {yuan ? <small>人民币 {yuan}</small> : null}
      </dd>
      <dd className="lg-calendar-detail">
        {total.requests === 0 ? '暂无请求' : <>
          <span>{total.priced.toLocaleString()} 条已计价</span>
          {total.unpriced > 0 ? <strong>{total.unpriced.toLocaleString()} 条待计价</strong> : null}
          {total.noUsage > 0 ? <span>{total.noUsage.toLocaleString()} 条无用量</span> : null}
        </>}
      </dd>
    </div>
  );
}

function AlertEditor({ settings, onClose, onSaved }: {
  settings: SpendAlert; onClose: () => void; onSaved: (settings: SpendAlert) => void;
}) {
  const [input, setInput] = useState(String(settings.thresholdUsd));
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const thresholdUsd = enabled ? Number(input) : settings.thresholdUsd;
    if (enabled && (!/^\d{1,9}(?:\.\d{1,2})?$/.test(input) || thresholdUsd <= 0)) {
      setError('请输入大于 0 的美元金额，整数最多九位，小数最多两位。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const result = await api.setDailySpendAlert({ enabled, thresholdUsd });
      if (result.success) onSaved(result.data);
      else setError(result.error.message);
    } catch {
      setError('未能确认是否保存成功，请刷新消费数据后核对。');
    } finally {
      setSaving(false);
    }
  }
  return (
    <form onSubmit={save} className="lg-spend-edit" aria-label="设置每日消费提醒"
      onKeyDown={e => { if (e.key === 'Escape' && !saving) onClose(); }}>
      <div>
        <label className="lg-spend-threshold">
          每日消费超过
          <input inputMode="decimal" aria-label="每日提醒金额（美元）" value={input} disabled={saving || !enabled}
            onChange={e => { setInput(e.target.value); setError(''); }} />
          美元
        </label>
        <label><input type="checkbox" checked={enabled} disabled={saving}
          onChange={e => { setEnabled(e.target.checked); setError(''); }} /> 仅通知我</label>
        <Button type="submit" variant="primary" disabled={saving}>{saving ? '保存中…' : enabled ? '保存提醒' : '关闭提醒'}</Button>
        <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>取消</Button>
      </div>
      <p>{settings.previewOnly
        ? '只统计美元消费。当前预览仅保存本分支的设置，不发送通知。'
        : '只统计美元消费，每天通过 MAP 个人通知提醒一次。已超过金额时也会提醒，模型调用照常进行。'}</p>
      {error ? <p role="alert">{error}</p> : null}
    </form>
  );
}

function useSpend(editing = false) {
  const cacheKey = resolveSpendCacheKey();
  const [data, setDataState] = useState<SpendOverview | null>(
    () => readViewCache<SpendOverview>(cacheKey)?.value ?? null,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);

  const setData = useCallback(
    (updater: SpendOverview | null | ((current: SpendOverview | null) => SpendOverview | null)) => {
      setDataState(current => {
        const next = typeof updater === 'function' ? updater(current) : updater;
        if (next && cacheKey) {
          writeViewCache(cacheKey, next, { freshMs: SPEND_FRESH_MS, staleMs: SPEND_STALE_MS });
        }
        return next;
      });
    },
    [cacheKey],
  );

  useEffect(() => {
    if (editing) return;
    let active = true;
    let pending = false;
    const cached = readViewCache<SpendOverview>(cacheKey);
    if (cached) {
      setDataState(cached.value);
    }
    async function read() {
      if (pending) return;
      pending = true;
      if (active) setRefreshing(true);
      try {
        const response = await api.getSpendOverview();
        if (!active) return;
        if (response.success && response.data?.month && response.data?.week && response.data?.today && response.data?.alert) {
          setDataState(response.data);
          writeViewCache(cacheKey, response.data, { freshMs: SPEND_FRESH_MS, staleMs: SPEND_STALE_MS });
          setUnavailable(false);
        } else setUnavailable(true);
      } catch {
        if (active) setUnavailable(true);
      } finally {
        pending = false;
        if (active) setRefreshing(false);
      }
    }
    void read();
    const refresh = () => { if (!document.hidden && !editing) void read(); };
    const timer = window.setInterval(refresh, 120_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [cacheKey, revision, editing]);

  return { data, setData, refreshing, unavailable, reload: () => setRevision(n => n + 1) };
}

// MAP 单点登录和独立登录通常先到接入页，保持原有的对话与引导入口。
export function EntrySpend() {
  const { data, unavailable } = useSpend();
  return (
    <Link to="/" className="lg-entry-spend" title="查看消费概览和每日提醒"
      aria-label={data
        ? '本周消费 ' + periodAmount(data.week) + ' ' + (separateYuan(data.week) ?? '') +
          '，本月消费 ' + periodAmount(data.month) + ' ' + (separateYuan(data.month) ?? '') + '，打开消费概览'
        : '打开消费概览'}>
      {data && !unavailable ? <>
        <EntryAmount label="本周" total={data.week} />
        <EntryAmount label="本月" total={data.month} />
      </> : unavailable ? (
        <span>前往概览重试</span>
      ) : (
        <span className="lg-skel-line is-sm" style={{ width: 96 }} role="status" aria-label="正在汇总消费" />
      )}
      <ArrowUpRight size={14} aria-hidden />
    </Link>
  );
}

export function CalendarSpend({ canReadLogs }: { canReadLogs: boolean }) {
  const [editing, setEditing] = useState(false);
  const { data, setData, refreshing, unavailable, reload } = useSpend(editing);
  const [saved, setSaved] = useState('');
  const header = useRef<HTMLDivElement>(null);
  const alert = data?.alert;
  const exceeded = alert?.enabled && data?.today.usd != null && data.today.usd > alert.thresholdUsd;
  const time = data && new Date(data.asOf).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  function close() {
    setEditing(false);
    header.current?.querySelector('button')?.focus();
  }
  return (
    <section className="lg-calendar-spend" aria-label="自然日消费">
      <div className="lg-calendar-head" ref={header}>
        <h2>
          消费概览 <span>北京时间{time ? ' ' + time : ''} · 周一起算</span>
          {refreshing && data ? <InlineRefreshBadge label="正在更新消费概览" /> : null}
        </h2>
        {alert?.canEdit ? <Button type="button" size="sm" aria-expanded={editing}
          onClick={() => { setSaved(''); setEditing(!editing); }}>
          {exceeded ? <BellRing size={15} aria-hidden /> : <Bell size={15} aria-hidden />}
          {alert.enabled ? '每日提醒 ' + displayAmount(alert.thresholdUsd) : '设置每日提醒'}
        </Button> : null}
      </div>
      {unavailable ? <div className="lg-inline-alert" role="alert">
        {data ? '更新失败，以下为上次读取的金额。' : '消费暂时无法读取。'}
        <Button size="sm" onClick={reload}><RefreshCw size={14} />重新读取</Button>
      </div> : null}
      {!data && !unavailable ? (
        <div
          className="lg-skel-cal"
          style={{ borderBottom: 0 }}
          role="status"
          aria-busy="true"
          aria-label="正在汇总消费"
          data-a3="calendar-spend-skeleton"
        >
          {[0, 1, 2].map((i) => (
            <div key={i} className="lg-skel-cell-stack">
              <span className="lg-skel-line is-sm" style={{ width: '34%', animationDelay: `${i * 70}ms` }} />
              <span className="lg-skel-line is-lg" style={{ width: '56%', animationDelay: `${i * 70 + 40}ms` }} />
              <span className="lg-skel-line is-sm" style={{ width: '48%', animationDelay: `${i * 70 + 80}ms` }} />
            </div>
          ))}
        </div>
      ) : null}
      {data ? <>
        <dl>
          <Period label="今日" total={data.today} canReadLogs={canReadLogs} asOf={data.asOf} />
          <Period label="本周" total={data.week} canReadLogs={canReadLogs} asOf={data.asOf} />
          <Period label="本月" total={data.month} canReadLogs={canReadLogs} asOf={data.asOf} />
        </dl>
        <div className="lg-calendar-caption">
          <span>优先采用上游金额，含估算的合计用 ≈ 标出。不同币种分开统计，待计价和无用量请求未计入。</span>
          {alert?.previewOnly && !editing ? <span>预览环境仅预演提醒，不发送通知。</span> : null}
          {exceeded ? <strong>今日已超过提醒金额</strong> : null}
          {saved ? <span role="status">{saved}</span> : null}
        </div>
        {editing && alert?.canEdit ? <AlertEditor settings={alert} onClose={close} onSaved={next => {
          setData(current => current && { ...current, alert: next });
          setSaved(next.previewOnly ? '已保存本分支预演设置' : next.enabled ? '已保存，每日仅通知你一次' : '已关闭每日提醒');
          close();
        }} /> : null}
      </> : null}
    </section>
  );
}
