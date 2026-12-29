import { useContext, useEffect, useState, type ReactNode } from 'react';
import { Activity, Boxes, Cpu, Database, Globe } from 'lucide-react';
import { apiRequest, ApiError } from '@/lib/api';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { browserHotspots } from './browserHotspots';

type Operation = { name: string; count: number; totalMs: number; maxMs: number; errors?: number; aborted?: number };
type Frame = { startedAt: string; durationMs: number; rows: Operation[] };
type Windows = { current: Frame; previous: Frame | null };
type ReadStat = Operation & {
  documents: number; maxDocuments: number; streamBatches?: number;
  streamYields?: number; streamYieldMs?: number;
};
type ReadFrame = Omit<Frame, 'rows'> & { rows: ReadStat[] };
type DatabaseReads = {
  current: ReadFrame; previous: ReadFrame | null; startup: ReadFrame;
  active: { name: string; count: number }[];
};
const memoryGroups = {
  branch: '分支服务', infrastructure: '项目基础设施', system: '系统基础设施',
  unmatched: '未匹配登记', ambiguous: '归属待核实',
};
type MemoryGroup = keyof typeof memoryGroups;
const labelNames = {
  application: 'CDS 应用标记', infrastructure: 'CDS 基础设施标记', job: 'CDS 任务标记', agent: 'CDS 智能体标记',
  managed: '其他 CDS 托管标记', typed: '有 CDS 类型标记', compose: '有 Compose 标记',
  unlabeled: '未见上述标记', unknown: '未能核对身份',
};
type MemoryTotals = { running: number; measured: number; memMiB: number };
type HostMemory = MemoryTotals & {
  sampledAt: number; intervalMs: number; hostUsedMiB: number | null; differenceMiB: number | null;
  groups: Record<MemoryGroup, MemoryTotals>;
  unmatchedByLabel?: Record<keyof typeof labelNames, MemoryTotals>;
};
const sources = { audit: '异地审计', backup: '基础设施备份', report: '验收报告', object: '其他对象', verification: '存储连接测试' };
type R2Usage = {
  startedAt: number;
  rows: Array<{
    source: keyof typeof sources; method: 'PUT' | 'HEAD' | 'GET' | 'DELETE'; attempts: number; inFlight: number;
    succeeded: number; notFound: number; throttled: number; otherHttpErrors: number; transportErrors: number;
    acceptedPutBytes: number;
  }>;
};

function r2Size(bytes: number) {
  if (bytes < 1000) return bytes + ' B';
  if (bytes < 1e6) return (bytes / 1e3).toFixed(2) + ' KB';
  if (bytes < 1e9) return (bytes / 1e6).toFixed(2) + ' MB';
  return (bytes / 1e9).toFixed(2) + ' GB';
}

function StorageRequests({ data }: { data: R2Usage }) {
  const rows = [...data.rows].sort((a, b) => b.attempts - a.attempts);
  const sum = (field: 'attempts' | 'notFound' | 'acceptedPutBytes') => rows.reduce((n, row) => n + row[field], 0);
  const total = sum('attempts');
  const puts = rows.reduce((n, row) => n + (row.method === 'PUT' ? row.attempts : 0), 0);
  return <Block icon={Boxes} title="R2 请求来源">
    <p className={hint}>全项目 · 本主控自 {new Date(data.startedAt).toLocaleString('zh-CN')} 累计，重启后重新计数。</p>
    {total === 0 ? <p className={hint}>本进程还没有记录到请求。</p> : <>
      <p className="my-2 text-sm font-medium break-words">
        {total.toLocaleString()} 次请求 · PUT {puts.toLocaleString()} 次 · 上传 {r2Size(sum('acceptedPutBytes'))} · 404 共 {sum('notFound')} 次
      </p>
      <details>
        <summary className="cursor-pointer text-sm">
          最频繁 · {sources[rows[0].source]} {rows[0].method} · {rows[0].attempts.toLocaleString()} 次
        </summary>
        <ol className={list}>{rows.map(r => <Row key={r.source + r.method}
          label={sources[r.source] + ' · ' + r.method} value={r.attempts.toLocaleString() + ' 次'}
          ratio={r.attempts / total}
          detail={['成功 ' + r.succeeded, r.method === 'PUT' && r2Size(r.acceptedPutBytes),
            '404 共 ' + r.notFound, '限流 ' + r.throttled, '其他响应异常 ' + r.otherHttpErrors,
            '请求未完成 ' + r.transportErrors, '进行中 ' + r.inFlight].filter(Boolean).join(' · ')} />)}</ol>
      </details>
    </>}
    <p className={hint}>仅统计本主控经 R2 客户端发出的请求。上传按 PUT 成功响应的声明长度累计，包含覆盖和重传。实际库存、校验结果和账单需另行核对。</p>
  </Block>;
}

interface Hotspots {
  r2?: R2Usage;
  hostMemory?: HostMemory | null;
  database?: DatabaseReads;
  generatedAt: string;
  requests: Windows & { active: {name: string; count: number}[] };
  thread: Windows & { streams: number; eventLoop: { samples: number; p99Ms: number } };
  builds: number | null;
  infrastructure?: null | {
    sampledAt: number;
    hostMiB: number | null;
    degraded?: boolean;
    rows: { label: string; system: boolean; memMiB: number; cpuPercent: number }[];
  };
  services: null | {
    sampledAt: number;
    intervalMs: number;
    services: { branch: string; service: string; cpuPercent: number; memUsedMB: number }[];
  };
}
const formatMs = (ms: number) => ms >= 1000 ? (ms / 1000).toFixed(2) + ' 秒' : (ms > 0 && ms < 1 ? '<1' : Math.round(ms)) + ' ms';
const time = (at: string | number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
const frameLabel = (f: Frame) => time(f.startedAt) + ' 起 · ' + (f.durationMs / 1000).toFixed(1) + ' 秒';

function Switch<T extends string>({ options, value, onChange, label }: {
  options: readonly T[]; value: T; onChange: (value: T) => void; label: string;
}) {
  return <div role="group" aria-label={label} className="flex max-w-full flex-wrap gap-1 rounded-md border bg-muted/30 p-0.5">
    {options.map(o => <button key={o} type="button" aria-pressed={value === o} onClick={() => onChange(o)}
      className="rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:font-semibold aria-pressed:text-foreground aria-pressed:shadow-sm">{o}</button>)}
  </div>;
}

function Block({ icon: Icon, title, tools, children }: {
  icon: typeof Activity; title: string; tools?: ReactNode; children: ReactNode;
}) {
  return <section aria-label={title} className="min-w-0 rounded-lg border bg-[hsl(var(--surface-raised))] px-4 py-4">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h3 className="flex items-center gap-2 text-sm font-semibold"><Icon className="h-4 w-4 text-muted-foreground" />{title}</h3>
      {tools}
    </div>
    {children}
  </section>;
}

function Row({ label, value, detail, ratio }: {label: string; value: string; detail: string; ratio: number}) {
  return <li className="min-w-0 space-y-1.5 py-2.5">
    <div className="flex items-start justify-between gap-2 text-sm">
      <span className="min-w-0 break-words font-medium [overflow-wrap:anywhere]">{label}</span>
      <span className="shrink-0 font-semibold tabular-nums">{value}</span>
    </div>
    <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
      <div className="h-full rounded-full bg-primary/75" style={{ width: Math.min(100, Math.max(0, ratio * 100)) + '%' }} />
    </div>
    <p className="text-xs leading-5 text-muted-foreground tabular-nums">{detail}</p>
  </li>;
}

const metrics = ['累计', '单次最长', '次数'] as const;
const serviceMetrics = ['CPU', '内存'] as const;
const windows = ['当前窗口', '上一窗口'] as const;
const hint = 'text-xs leading-5 text-muted-foreground';
const list = 'mt-1 divide-y divide-border/60';

function Operations({ frame, requests }: { frame: Frame | null; requests?: boolean }) {
  const [sort, setSort] = useState<typeof metrics[number]>('累计');
  const metric = (row: Operation) => sort === '累计' ? row.totalMs : sort === '单次最长' ? row.maxMs : row.count;
  const rows = [...frame?.rows ?? []].sort((a, b) => metric(b) - metric(a));
  const [all, setAll] = useState(false);
  return <Block icon={requests ? Activity : Cpu} title={requests ? '主控请求' : '主线程'}
    tools={<Switch options={metrics} value={sort} onChange={setSort} label={requests ? '请求排序' : '主线程排序'} />}>
    <p className={hint}>{requests ? '全站已结束的常用操作，含异步等待。并发耗时可重叠，不能换算成 CPU。' : '主控同步工作与内存回收。只统计已埋点的操作，分段可能重叠。'}</p>
    <p className={hint}>{frame ? frameLabel(frame) : '尚未形成上一窗口'}</p>
    {frame && !rows.length && <p className="py-4 text-sm text-muted-foreground">当前时间段没有记录到操作</p>}
    <ol className={list}>{rows.slice(0, all ? rows.length : 5).map(r => {
      const failure = [r.errors && '5xx ' + r.errors + ' 次', r.aborted && '中途断开 ' + r.aborted + ' 次'].filter(Boolean);
      return <Row key={r.name} label={r.name} ratio={metric(r) / (metric(rows[0]) || 1)}
        value={sort === '次数' ? r.count + ' 次' : formatMs(metric(r))}
        detail={[sort !== '次数' && r.count + ' 次', sort !== '累计' && '累计 ' + formatMs(r.totalMs),
          sort !== '单次最长' && '最长 ' + formatMs(r.maxMs), ...failure].filter(Boolean).join(' · ')} />;
    })}</ol>
    {rows.length > 5 && <button type="button" className="py-1 text-xs font-medium text-primary" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? '收起' : '全部 ' + rows.length + ' 项'}</button>}
  </Block>;
}

const databaseMetrics = ['累计耗时', '读取行数', '单次最长'] as const;
function DatabaseUsage({ data, period }: { data: DatabaseReads; period: 'current' | 'previous' }) {
  const [sort, setSort] = useState<typeof databaseMetrics[number]>('累计耗时');
  const [startup, setStartup] = useState(false);
  const [all, setAll] = useState(false);
  const frame = data[startup ? 'startup' : period];
  const measure = (row: ReadStat) => sort === '读取行数' ? row.documents : sort === '单次最长' ? row.maxMs : row.totalMs;
  const rows = [...frame?.rows ?? []].sort((a, b) => measure(b) - measure(a));
  const top = rows.length ? measure(rows[0]) : 0;
  return <Block icon={Database} title="MongoDB 批量读取"
    tools={<Switch options={databaseMetrics} value={sort} onChange={setSort} label="数据库读取排序" />}>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" aria-pressed={startup} onClick={() => setStartup(!startup)}
        className="rounded border px-2 py-1 text-xs aria-pressed:bg-primary aria-pressed:text-primary-foreground">启动后 2 分钟</button>
      <span className={hint}>{frame ? frameLabel(frame) : '尚未形成上一窗口'}</span>
    </div>
    <p className={hint}>按完成时刻统计主控的部分批量查询，含数据库等待和解码。行数为返回的文档数，并发耗时会重叠。</p>
    {rows.some(r => r.streamYields && r.streamYieldMs !== undefined) &&
      <p className={hint}>主控会暂停长查询的处理，让其他请求先执行。恢复等待已计入累计耗时。</p>}
    {!!data.active.length && <p className={hint}>正在读取 · {data.active.map(a => a.name + ' × ' + a.count).join('　')}</p>}
    {frame && !rows.length && <p className={hint}>当前时段没有已完成的批量读取。</p>}
    <ol className={list}>{rows.slice(0, all ? rows.length : 5).map(r =>
      <Row key={r.name} label={r.name} ratio={top ? measure(r) / top : 0}
        value={sort === '读取行数' ? r.documents + ' 行' : formatMs(measure(r))}
        detail={[r.count + ' 次', r.documents + ' 行', '单次最多 ' + r.maxDocuments + ' 行',
          r.streamBatches && '流式读取 ' + r.streamBatches + ' 批',
          r.streamYields && r.streamYieldMs !== undefined &&
            `让出主线程 ${r.streamYields} 次，恢复等待 ${formatMs(r.streamYieldMs)}`,
          '最长 ' + formatMs(r.maxMs), r.errors && '失败 ' + r.errors + ' 次'].filter(Boolean).join(' · ')} />)}
    </ol>
    {rows.length > 5 && <button type="button" aria-expanded={all} onClick={() => setAll(!all)}
      className="mt-1 text-xs text-primary">{all ? '收起' : '查看全部 ' + rows.length + ' 项'}</button>}
  </Block>;
}

function formatMemory(n: number) {
  return Math.abs(n) >= 1024 ? (n / 1024).toFixed(2) + ' GiB' : n.toFixed(1) + ' MiB';
}

function HostMemoryUsage({ frame }: { frame: HostMemory | null }) {
  if (!frame) return <Block icon={Boxes} title="本机内存归属">
    <p className={hint}>尚无近期盘点。打开面板后随下一轮采样更新，通常需要 30 秒。</p>
  </Block>;
  const groups = (Object.keys(memoryGroups) as MemoryGroup[]).sort((a, b) => frame.groups[b].memMiB - frame.groups[a].memMiB);
  const partial = frame.measured < frame.running;
  return <Block icon={Boxes} title="本机内存归属">
    <p className={hint}>{time(frame.sampledAt)} · 全项目 · 容器工作集 {formatMemory(frame.memMiB)} · 已测 {frame.measured}/{frame.running}</p>
    {partial && <p className="text-xs text-warn">还有 {frame.running - frame.measured} 个容器缺读数，合计只含已测部分。</p>}
    <ol className={list}>{groups.filter(k => frame.groups[k].running || k === 'unmatched').map(k => {
      const r = frame.groups[k];
      return <Row key={k} label={memoryGroups[k]} ratio={r.memMiB / (frame.memMiB || 1)}
        value={r.running && !r.measured ? '缺读数' : formatMemory(r.memMiB)}
        detail={'已测 ' + r.measured + '/' + r.running + ' 个容器'} />;
    })}</ol>
    {!!frame.groups.unmatched.running && frame.unmatchedByLabel && (
      <div className="rounded-md border border-[hsl(var(--hairline))] p-2 text-xs">
        <p className="font-medium">未匹配登记的容器 · 按标签核对</p>
        <ul className="mt-1 space-y-1">
          {(Object.keys(labelNames) as (keyof typeof labelNames)[]).map(key => {
            const r = frame.unmatchedByLabel?.[key];
            if (!r?.running) return null;
            return <li key={key} className="flex flex-wrap justify-between gap-x-2">
              <span>{labelNames[key]} · {r.running} 个</span>
              <span className="font-mono tabular-nums">{r.measured ? formatMemory(r.memMiB) : '缺读数'}
                {r.measured < r.running && `（已测 ${r.measured}/${r.running}）`}</span>
            </li>;
          })}
        </ul>
        <p className={hint}>优先显示 CDS 托管标记。标签只供排查，无法证明容器可停。</p>
      </div>
    )}
    {frame.hostUsedMiB != null && <p className={hint}>主机已用 {formatMemory(frame.hostUsedMiB)}
      {frame.differenceMiB != null && <> · 与容器合计相差 {formatMemory(frame.differenceMiB)}。差值含系统进程、缓存口径和采样时间差。</>}</p>}
    <p className={hint}>未匹配表示本机运行容器未在分支或基础设施清单中找到。可能包含构建和辅助服务，清理前需核实归属。</p>
  </Block>;
}

function InfrastructureMemory({ frame }: { frame: NonNullable<Hotspots['infrastructure']> }) {
  const { hostMiB, rows } = frame;
  const format = formatMemory;
  const [expanded, setExpanded] = useState(false);
  return <Block icon={Database} title="基础设施内存"
    tools={rows.length > 5 && <button type="button" className="ops-link" aria-expanded={expanded}
      onClick={()=>setExpanded(!expanded)}>{expanded ? '收起' : '查看全部 ' + rows.length + ' 项'}</button>}>
    {frame.degraded && <p className="text-xs leading-5 text-warn" role="status">基础设施采样不完整。下轮自动重试，持续缺测请查看采集告警。</p>}
    <p className={hint}>{time(frame.sampledAt)} 采样{hostMiB ? ' · 主机 ' + format(hostMiB) : ''} · 只显示已确认运行且有读数的容器</p>
    <ol className={list}>{rows.slice(0, expanded ? undefined : 5).map(r => {
      const share = hostMiB && hostMiB > 0 ? (100 * r.memMiB / hostMiB).toFixed(1) + '% 主机内存 · ' : '';
      return <Row key={String(r.system) + r.label} label={r.system ? r.label : '本项目 · ' + r.label}
        value={format(r.memMiB)} ratio={r.memMiB / (rows[0].memMiB || 1)}
        detail={share + 'CPU ' + r.cpuPercent.toFixed(1) + '%'}/>;
    })}</ol>
    <p className={hint}>Docker 容器工作集与进程 RSS 口径不同。缓存也占内存，删数据未必释放等量内存。</p>
  </Block>;
}

function ServiceUsage({ data }: {data: Hotspots}) {
  const [sort, setSort] = useState<typeof serviceMetrics[number]>('CPU');
  const frame = data.services;
  const rows = [...frame?.services ?? []];
  const score = (r: typeof rows[number]) => sort === 'CPU' ? r.cpuPercent : r.memUsedMB;
  const cpu = (n: number) => n.toFixed(1) + '%';
  const mem = (n: number) => n >= 1024 ? (n / 1024).toFixed(2) + ' GB' : Math.round(n) + ' MB';
  rows.sort((a, b) => score(b) - score(a));
  return <Block icon={Boxes} title="本项目服务"
    tools={<Switch options={serviceMetrics} value={sort} onChange={setSort} label="服务排序" />}>
    <p className={hint}>本机容器按分支和服务列出前五项。CPU 以单核为 100%。</p>
    <p className={hint}>{frame && '采样于 ' + time(frame.sampledAt)}{data.builds !== null && (frame ? ' · ' : '') + '近 1 小时构建 ' + data.builds + ' 次'}</p>
    {!rows.length && <p className="py-4 text-sm text-muted-foreground">暂无可归属的近期本机采样，远端执行器不计入。</p>}
    <ol className={list}>{rows.slice(0, 5).map((r, i) => <Row key={i} label={r.branch + ' / ' + r.service}
      value={sort === 'CPU' ? cpu(r.cpuPercent) : mem(r.memUsedMB)} ratio={score(r) / (score(rows[0]) || 1)}
      detail={sort === 'CPU' ? '内存 ' + mem(r.memUsedMB) : 'CPU ' + cpu(r.cpuPercent)} />)}</ol>
  </Block>;
}

export function HotspotReport({ data, local, hasProject }: {
  data: Hotspots | null; local: ReturnType<typeof browserHotspots>; hasProject: boolean;
}) {
  const [period, setPeriod] = useState<typeof windows[number]>('当前窗口');
  const key = period === '当前窗口' ? 'current' : 'previous';
  const active = data?.requests.active ?? [];
  return <div className="min-w-0 space-y-4">
    {data && <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">操作耗时与资源占用</h2>
        <Switch options={windows} value={period} onChange={setPeriod} label="主控请求、主线程与数据库的统计时段" />
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
        <span>进行中 <strong>{active.reduce((n, a) => n + a.count, 0)}</strong></span>
        <span>事件流 <strong>{data.thread.streams}</strong></span>
        <span>当前事件循环 P99 <strong>{data.thread.eventLoop.samples ? formatMs(data.thread.eventLoop.p99Ms) : '待采样'}</strong></span>
        <span className={hint}>{time(data.generatedAt)} 更新</span>
      </div>
      {active.length > 0 && <p className={hint}>当前请求 · {active.map(a => a.name + ' × ' + a.count).join('　')}</p>}
      <p className={hint}>主控请求、主线程与数据库各按 60 秒分段。条长按本栏最高值比较。切换时段不影响实时指标、容器与本页采样。</p>
    </div>}
    <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
      {data && <Operations frame={data.requests[key]} requests />}
      {data && hasProject && <ServiceUsage data={data} />}
      {data?.hostMemory !== undefined && <HostMemoryUsage frame={data.hostMemory} />}
      {hasProject && data?.infrastructure && <InfrastructureMemory frame={data.infrastructure} />}
      {data && <Operations frame={data.thread[key]} />}
      {data?.database && <DatabaseUsage key={key} data={data.database} period={key} />}
      {data?.r2 && <StorageRequests data={data.r2} />}
      <Block icon={Globe} title="本标签页">
        <p className={hint}>浏览器近 60 秒留存的同源请求，每类取最慢一次。发出前包括排队和建连，等首字节包括网络和服务端处理。</p>
        {!local.length && <p className="py-4 text-sm text-muted-foreground">本标签页近一分钟没有可用的请求样本。浏览器缓冲区已满时，刷新页面后重新操作。</p>}
        <ol className={list}>{local.map(r => <Row key={r.name} label={r.name} value={formatMs(r.totalMs)}
          ratio={r.totalMs / (local[0].totalMs || 1)}
          detail={[r.protocol, r.count + ' 次', '发出前 ' + formatMs(r.beforeMs), '等首字节 ' + formatMs(r.ttfbMs)].join(' · ')} />)}</ol>
      </Block>
    </div>
  </div>;
}

export default function OperationHotspots({ projectId, refresh }: {projectId?: string; refresh: number}) {
  const { status } = useContext(ConsoleAuthContext);
  const user = status?.user;
  const owner = user?.isSystemOwner === true && user.authProvider !== 'sso';
  return <HotspotPanel key={JSON.stringify([projectId, user?.id, owner])} projectId={projectId} owner={owner} refresh={refresh} />;
}

function HotspotPanel({ projectId, owner, refresh }: {projectId?: string; owner: boolean; refresh: number}) {
  const [data, setData] = useState<Hotspots | null>(null);
  const [local, setLocal] = useState(() => browserHotspots());
  const [message, setMessage] = useState('');
  useEffect(() => {
    let request: AbortController | undefined;
    let timeout: number | undefined;
    const stop = () => {
      window.clearTimeout(timeout);
      request?.abort();
      request = undefined;
    };
    const load = async () => {
      if (document.hidden || request) return;
      setLocal(browserHotspots());
      if (!owner) return;
      const controller = new AbortController();
      request = controller;
      timeout = window.setTimeout(() => controller.abort(), 8000);
      try {
        const path = '/api/cds-system/diagnostics/operation-hotspots' + (projectId ? '?project=' + encodeURIComponent(projectId) : '');
        const next = await apiRequest<Hotspots>(path, { signal: controller.signal, headers: { 'X-CDS-Poll': 'true' } });
        if (request === controller) { setData(next); setMessage(''); }
      } catch (err) {
        if (request !== controller) return;
        setData(null);
        setMessage(err instanceof ApiError && [401, 403].includes(err.status)
          ? '没有系统观测权限，当前仅显示本标签页。' : '系统观测暂不可用，仍可查看本页耗时。');
      } finally {
        if (request === controller) { window.clearTimeout(timeout); request = undefined; }
      }
    };
    const visibility = () => { if (document.hidden) stop(); else void load(); };
    document.addEventListener('visibilitychange', visibility);
    void load();
    const timer = window.setInterval(() => void load(), 15000);
    return () => { stop(); window.clearInterval(timer); document.removeEventListener('visibilitychange', visibility); };
  }, [owner, projectId, refresh]);
  return <>
    {!data && <p role="status" className="mb-4 text-sm text-muted-foreground">{!owner
      ? '本页测速仅在浏览器内计算。全站和服务资源数据限系统管理员查看。' : message || '正在读取主控与容器采样…'}</p>}
    <HotspotReport data={data} local={local} hasProject={Boolean(projectId)} />
  </>;
}
