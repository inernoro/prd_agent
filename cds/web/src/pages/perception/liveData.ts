import { useContext, useEffect, useState } from 'react';
import { ConsoleAuthContext } from '@/components/layout/AppShell';
import { ApiError, apiRequest } from '@/lib/api';
import {
  isPerceptionSnapshot,
  type PerceptionLive,
  type PerceptionSnapshot,
  type ObservationFault,
} from '../../../../src/shared/perception';

export type Live = PerceptionSnapshot;
export type Feed = Exclude<PerceptionLive, { status: 'idle' | 'restricted' | 'unavailable' }>;
export type Display = PerceptionLive | { status: 'pending' };
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const calendar = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric' });
export const dayOf = (at: number) => calendar.format(at);
export const timeOf = (at?: number | null) => (at ? clock.format(at) : '—');
export const seconds = (a: number, b: number) => (Math.max(0, a - b) / 1000).toFixed(1) + ' 秒';
export const faultMessage: Record<ObservationFault, string> = {
  revision: 'MAP 运行版本已变化，暂停关联',
  incomplete: '目录缺少文学对话证据',
  stale: '采样时间重复或过期',
  invalid: '采样格式无法核验',
  timeout: 'MAP 读取超时',
  source: 'MAP 响应无法读取',
  audit: '采样证据写入失败，请检查状态目录',
  queue: '自愈回执待核验',
  manual: '连续复查失败，需要人工接手',
};

export function useLive() {
  const { status, pending } = useContext(ConsoleAuthContext);
  const owner = status?.enabled && status?.user?.isSystemOwner;
  const [attempt, restart] = useState(0);
  const [current, set] = useState<Display>({ status: 'pending' });
  const identity = status?.user?.id;
  useEffect(() => {
    if (pending) return;
    if (!owner) {
      set({ status: 'restricted' });
      return;
    }
    let closed = false;
    const initial = performance.now();
    let timer: number | undefined;
    let request: AbortController | null = null;
    async function refresh() {
      if (closed || document.hidden || request) return;
      clearTimeout(timer);
      request = new AbortController();
      const timeout = window.setTimeout(() => request?.abort(), 8000);
      let wait = 2500;
      try {
        const result = await apiRequest<PerceptionLive>('/api/perception/live', {
          signal: request.signal,
          retryTransient: false,
        });
        if (closed) return;
        if (
          (result?.status === 'live' || result?.status === 'stale') &&
          isPerceptionSnapshot(result.data) &&
          Number.isSafeInteger(result.ageMs) &&
          result.ageMs >= 0
        ) {
          if (!result.data.sweep && !result.data.fault) wait = 750;
          set(result);
        } else {
          set({ status: result?.status === 'idle' ? 'idle' : 'unavailable' });
          wait = result?.status === 'idle' && performance.now() - initial < 10_000 ? 750 : 5000;
        }
      } catch (e) {
        if (closed) return;
        const denied = e instanceof ApiError && (e.status === 401 || e.status === 403);
        set({ status: denied ? 'restricted' : 'unavailable' });
        wait = denied ? 0 : 5000;
      } finally {
        clearTimeout(timeout);
        request = null;
        if (!closed && wait) timer = window.setTimeout(refresh, wait);
      }
    }
    document.addEventListener('visibilitychange', refresh);
    void refresh();
    return () => {
      closed = true;
      clearTimeout(timer);
      request?.abort();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [owner, identity, pending, attempt]);
  return {
    feed: pending ? ({ status: 'pending' } as const) : owner ? current : ({ status: 'restricted' } as const),
    retry: () => restart((t) => t + 1),
  };
}

export function latest(s: Live) {
  return s.focus && s.focus.at >= (s.sweep?.at ?? 0) ? s.focus : s.sweep;
}

export function titleFor(feed: Feed) {
  const s = feed.data;
  const latestModel = latest(s);
  if (feed.status === 'stale')
    return { tone: 'muted', tag: '已断流', title: '感知进程未更新', sub: '保留最后一次采集，当前状态未知' };
  if (s.fault)
    return { tone: 'risk', tag: '采集中断', title: faultMessage[s.fault.code], sub: '保留上次观测，等待独立进程重试' };
  if (!latestModel)
    return { tone: 'cold', tag: '采集中', title: '正在核对文学创作链路', sub: '汇合探活日志、应用就绪状态和模型目录' };
  if (
    s.incident?.closedAt &&
    s.ticket?.verifiedAt &&
    latestModel.available === latestModel.total &&
    latestModel.defaultAvailable === true
  )
    return { tone: 'ok', tag: '已恢复', title: '原模型已完成创作并保存', sub: '原线路连续两次复查通过，预警已解除' };
  if (!latestModel.unavailable && s.incident?.alertedAt && !s.incident.closedAt) {
    const saved = s.focus?.recovery?.markers;
    return {
      tone: 'warm',
      tag: '待复核',
      title: saved ? '已保存，等待原线路复核' : '等待原模型完成创作',
      sub: saved
        ? '原模型已保存 ' + saved + ' 个配图标记 · 原线路须连续通过两次复查'
        : '目录读数不足以证明生成和保存成功，预警保留',
    };
  }
  if (latestModel.unavailable) {
    const confirmed = Boolean(s.incident?.alertedAt);
    const coverage = latestModel.available + ' / ' + latestModel.total + ' 项可用';
    const primary =
      latestModel.defaultAvailable === true
        ? '默认项可用'
        : latestModel.defaultAvailable === false
          ? '默认项不可用'
          : '默认项待核验';
    const probe = latestModel.probeEligible ? ' · ' + latestModel.probeEligible + ' 项可复测' : '';
    return {
      tone: confirmed ? 'risk' : 'warm',
      tag: confirmed ? '风险预警' : '初次发现',
      title: '文学对话有 ' + latestModel.unavailable + ' 个模型不可用',
      sub:
        s.focus?.lastQuotaAt && latestModel === s.focus
          ? coverage + ' · ' + primary + ' · 原线路 ' + dayOf(s.focus.lastQuotaAt) + '曾因额度用尽被拒'
          : coverage + ' · ' + primary + probe + (confirmed ? ' · 2 次盘查合并为 1 条预警' : ' · 等待独立复核'),
    };
  }
  if (latestModel.total !== latestModel.available || latestModel.defaultAvailable !== true)
    return { tone: 'muted', tag: '证据不足', title: '部分模型状态待确认', sub: '暂时无法确认所有目录项的可用性' };
  return {
    tone: 'ok',
    tag: '已核验',
    title: '文学对话目录可用',
    sub: '本次核对 ' + latestModel.total + ' 项 · 生成与保存体验仍需真实请求验证',
  };
}

export function describe(e: Live['events'][number]) {
  const { value: v, extra: x } = e;
  return {
    version: 'MAP 运行版本与部署目标一致',
    poll: 'GET /  ·  HTTP ' + v + '  ·  ' + x + ' ms  ·  探活已分流',
    traffic: '业务请求 ' + v + ' 次，文学接口 ' + x + ' 次',
    ready: v ? '应用就绪检查通过' : '应用未就绪',
    gap: '超过 150 秒没有探活日志',
    sweep: '目录盘查发现 ' + v + ' / ' + x + ' 项不可用',
    expedite: v ? '文学接口新增 ' + v + ' 次 5xx，提前盘查' : '探活收到 HTTP ' + x + '，提前盘查',
    risk: '捕获文学对话目录风险',
    warning: '两次命中，合并为一条预警',
    queue: '原模型不可用，已进入自愈队列',
    start: '自愈中心接手，读取独立探针',
    guard: '已启用每 ' + v + ' 秒一次的专项复查',
    focus: '专项复查  ·  ' + v + ' / ' + x + ' 项不可用',
    quota: v ? dayOf(v) + '原线路曾因额度用尽被拒' : '原线路曾因额度用尽被拒',
    attempt: '文学创作向原模型发起请求',
    saved: '原模型完成生成，已保存 ' + v + ' 个配图标记',
    fallback: '本次使用了替代结果，原模型仍待核验',
    failed: '缺少原线路完成凭证，保留预警',
    verified: '原线路连续两次复查通过',
    restored: '原模型已恢复，解除原预警',
    interrupted: '采集或复查证据中断',
    resumed: '已重新取得有效采样',
  }[e.kind];
}

export function intervalLabel(seconds: number) {
  if (seconds % 3600 === 0) return seconds / 3600 + ' 小时';
  if (seconds % 60 === 0) return seconds / 60 + ' 分钟';
  return seconds + ' 秒';
}

// 只给当前未结案的原线路生成交接文本。浏览器不接触上游文案、密钥或用户数据。
export function quotaHandoff(feed: Feed): string | null {
  const s = feed.data;
  const row = s.focus;
  const recovery = row?.recovery;
  const model = recovery?.modelCode;
  if (
    feed.status !== 'live' ||
    s.fault ||
    !s.incident?.alertedAt ||
    s.incident.closedAt ||
    !s.ticket?.appliedAt ||
    s.ticket.verifiedAt ||
    !row?.lastQuotaAt ||
    !model ||
    row.unavailable !== 1 ||
    latest(s)?.unavailable !== 1 ||
    row.at < s.incident.alertedAt - 1000 ||
    !['waiting', 'failed', 'fallback'].includes(recovery.phase)
  )
    return null;
  return [
    'MAP 测试环境 · 文学创作 · ' + model,
    '北京时间 ' +
      dayOf(row.lastQuotaAt) +
      ' ' +
      timeOf(row.lastQuotaAt) +
      '，同一线路曾因额度用尽被拒。当前额度尚未核实。',
    '请在供应商后台核对原线路额度和重置规则，无需传递密钥。',
    '额度可用后，由获授权的使用者用原模型生成并保存配图标记。感知系统连续两次复核通过后解除预警。',
    '测试版本 ' + s.revision.slice(0, 8) + ' · 回执 #' + s.ticket.id.slice(0, 12),
  ].join('\n');
}

export function guardState(s: Live) {
  const j = s.ticket;
  if (!j) return s.incident?.alertedAt ? '等待自愈中心接手' : '等待可处置的预警';
  if (s.incident?.closedAt && j.verifiedAt) return '原模型已恢复';
  if (j.state === 'needs-human') return '复查失败，需要人工接手';
  if (j.appliedAt) {
    const receipt = s.focus?.recovery;
    if (receipt && receipt.observedAt >= (s.incident?.firstAt ?? Infinity)) {
      switch (receipt.phase) {
        case 'running':
          return '原模型处理中';
        case 'fallback':
          return '已降级 · 保留预警';
        case 'failed':
          return '未通过 · 保留预警';
        case 'delivered':
          return '已保存 · 待复核';
        case 'confirmed':
          return s.incident?.firstGoodAt ? '原线路复查 1 / 2' : '已保存 · 待复核';
      }
    }
    if (s.focus?.lastQuotaAt) return '上次额度用尽 · 待核对';
    if (s.focus?.probeEligible || (receipt && s.focus?.unavailable === 0)) return '等待真实创作请求';
    return s.focus?.unavailable ? '等待网关开放原线路' : '缺少原模型回执';
  }
  if (j.state === 'diagnosing') return '正在接入专项探针';
  return j.attempts ? '等待队列重试' : '已进入自愈队列';
}
