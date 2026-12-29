import { useEffect, useRef, useState } from 'react';
import { Clock3, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { ApiError, apiRequest } from '@/lib/api';
import type { BranchResource } from '@/lib/resources';
import { webReadLimits, webReadMinutes, type SqlWebAccess, type SqlWebRows } from '../../../../src/shared/sqlserver-web-read';

type Catalog = { databases: string[]; omitted?: number };
const control = 'h-9 min-w-0 max-w-full rounded-md border border-border bg-background px-2 text-sm text-foreground';
function failure(error: unknown) {
  return error instanceof ApiError ? error.message : '连接中断，请检查网络后重试。';
}

export function SqlServerWebReadPanel({ resource }: { resource: Pick<BranchResource, 'id' | 'branchId' | 'branchName' | 'status' | 'serviceName'> }) {
  if (resource.status !== 'running' || !resource.branchId) {
    return <p role="status" className="p-3 text-sm">请先启动该分支的 SQL Server 实例，再打开网页临时只读。</p>;
  }
  const url = `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/data/sqlserver-read`;
  return <WebRead key={url} url={url} name={resource.serviceName} branch={resource.branchName || resource.branchId} />;
}

function post<T>(url: string, body: unknown) {
  return apiRequest<T>(url, { method: 'POST', body, retryTransient: false });
}

function WebRead({ url, name, branch }: { url: string; name: string; branch: string }) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [database, setDatabase] = useState('');
  const [minutes, setMinutes] = useState(15);
  const [access, setAccess] = useState<SqlWebAccess>();
  const [table, setTable] = useState(0);
  const [limit, setLimit] = useState(10);
  const [result, setResult] = useState<SqlWebRows>();
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState<'catalog' | 'open' | 'read' | 'close' | null>('catalog');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const currentId = useRef('');

  useEffect(() => {
    const token = ++generation.current;
    setBusy('catalog');
    setError('');
    void post<Catalog>(url, { action: 'catalog' }).then(data => {
      if (token !== generation.current) return;
      setCatalog(data);
      setDatabase(data.databases.length === 1 ? data.databases[0] : '');
    }).catch(e => {
      if (token === generation.current) setError(failure(e));
    }).finally(() => {
      if (token === generation.current) setBusy(null);
    });
    return () => {
      generation.current++;
      // On navigation, end immediately if reachable. The server also enforces the deadline.
      if (currentId.current) void post(url, { action: 'close', id: currentId.current }).catch(() => {});
      currentId.current = '';
    };
  }, [url, refresh]);

  function clear(message: string) {
    generation.current++;
    currentId.current = '';
    setAccess(undefined);
    setResult(undefined);
    setFilter('');
    setError('');
    setBusy(null);
    setNotice(message);
  }

  useEffect(() => {
    if (!access) return;
    const update = () => {
      const time = Date.now();
      setNow(time);
      if (time >= access.expiresAt && currentId.current === access.id) clear('访问已到期，本次查询结果已清除。');
    };
    const timer = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', update); };
  }, [access]);

  async function open() {
    const token = ++generation.current;
    setBusy('open');
    setNotice('');
    setError('');
    try {
      const data = await post<SqlWebAccess>(url, { action: 'open', database, minutes });
      if (token !== generation.current) {
        await post(url, { action: 'close', id: data.id });
        return;
      }
      currentId.current = data.id;
      setNow(Date.now());
      setAccess(data);
      setTable(data.tables[0]?.id ?? 0);
    } catch (e) {
      if (token === generation.current) setError(failure(e));
    } finally {
      if (token === generation.current) setBusy(null);
    }
  }

  async function query(active: SqlWebAccess) {
    const token = ++generation.current;
    setBusy('read');
    setError('');
    setResult(undefined);
    setFilter('');
    try {
      const data = await post<SqlWebRows>(url, { action: 'read', id: active.id, tableId: table, limit });
      if (token !== generation.current) return;
      if (Date.now() >= active.expiresAt) clear('访问已到期，本次查询结果已清除。');
      else setResult(data);
    } catch (e) {
      if (token !== generation.current) return;
      if (e instanceof ApiError && [401, 403, 410].includes(e.status)) clear('访问已结束。');
      setError(failure(e));
    } finally {
      if (token === generation.current) setBusy(null);
    }
  }

  async function close(active: SqlWebAccess) {
    const token = ++generation.current;
    setBusy('close');
    setError('');
    setResult(undefined);
    try {
      await post(url, { action: 'close', id: active.id });
      if (token === generation.current) clear('已结束只读访问。');
    } catch {
      if (token === generation.current) {
        setBusy(null);
        setError('未确认访问已结束，请重试。到期后服务端会自动拒绝查询。');
      }
    }
  }

  const seconds = access ? Math.ceil(Math.max(0, access.expiresAt - now) / 1000) : 0;
  const rows = result?.rows.filter(row => !filter || row.some(v => v?.toLowerCase().includes(filter.toLowerCase()))) ?? [];
  return <section aria-label="SQL Server 网页临时只读" className="min-w-0 space-y-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h3 className="break-all font-semibold">{access ? access.database : '网页临时只读'}</h3>
        <p className="mt-1 break-all text-xs text-muted-foreground">项目共享实例 {name} · 分支 {branch}</p>
      </div>
      {access && <div className="flex flex-wrap items-center gap-3">
        <span className="inline-flex items-center gap-1 tabular-nums text-muted-foreground"><Clock3 className="h-4 w-4" />剩余 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
        <Button size="sm" variant="outline" disabled={busy === 'close'} onClick={() => void close(access)}>{busy === 'close' ? '正在结束' : '结束访问'}</Button>
      </div>}
    </div>
    {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
    {busy === 'catalog' ? <ContentLoading label="读取可访问的数据库" variant="rows" /> : !access ? <>
      <p className="text-xs leading-5 text-muted-foreground">只读查看所选库的表和数据，无需密码或开放端口。离开面板时会请求结束访问，到期后自动失效。</p>
      {catalog?.databases.length ? <div className="flex flex-wrap items-end gap-3">
        <label className="grid min-w-0 flex-1 basis-52 gap-1">数据库
          <select className={control} value={database} disabled={!!busy} onChange={e => setDatabase(e.target.value)}>
            <option value="" disabled>请选择数据库</option>
            {catalog.databases.map(db => <option key={db}>{db}</option>)}
          </select>
        </label>
        <label className="grid gap-1">访问时长
          <select className={control} value={minutes} disabled={!!busy} onChange={e => setMinutes(Number(e.target.value))}>
            {webReadMinutes.map(n => <option key={n} value={n}>{n} 分钟</option>)}
          </select>
        </label>
        <Button disabled={!database || !!busy} onClick={() => void open()}>{busy === 'open' && <Loader2 className="animate-spin" />}{busy === 'open' ? '读取表清单' : '开始只读访问'}</Button>
      </div> : catalog && <p>暂时没有可访问的业务库，请核对实例和分支授权。</p>}
      {!!catalog?.omitted && <p className="text-xs text-muted-foreground">另有 {catalog.omitted} 个库的名称暂不支持，当前仅支持字母或下划线开头的英文、数字和下划线组合。</p>}
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setRefresh(v => v + 1)}>刷新数据库</Button>
    </> : access.tables.length ? <>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid min-w-0 flex-1 basis-52 gap-1">数据表
          <select className={control} value={table} disabled={!!busy} onChange={e => { setTable(Number(e.target.value)); setResult(undefined); setFilter(''); }}>
            {access.tables.map(t => <option key={t.id} value={t.id}>{t.schema}.{t.name}</option>)}
          </select>
        </label>
        <label className="grid gap-1">最多返回
          <select className={control} value={limit} disabled={!!busy} onChange={e => { setLimit(Number(e.target.value)); setResult(undefined); }}>
            {webReadLimits.map(n => <option key={n} value={n}>{n} 行</option>)}
          </select>
        </label>
        <Button disabled={!!busy} onClick={() => void query(access)}>{busy === 'read' && <Loader2 className="animate-spin" />}{busy === 'read' ? '读取中' : '查询数据'}</Button>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">抽样显示前 50 个可预览的普通列，每格最多 256 个字符。跳过计算列、加密列和二进制内容。</p>
      {result && <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span role="status">显示 {rows.length} / {result.rows.length} 行</span>
          <input aria-label="筛选本次结果" placeholder="筛选本次结果" className={control} value={filter} onChange={e => setFilter(e.target.value)} />
        </div>
        <div className="max-h-[50vh] max-w-full overflow-auto rounded-lg border border-border">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-muted"><tr>{result.columns.map(c => <th key={c} className="whitespace-nowrap px-3 py-2">{c}</th>)}</tr></thead>
            <tbody>{rows.map((row, i) => <tr key={i} className="even:bg-muted/50">{row.map((cell, j) =>
              <td key={j} className="max-w-xs whitespace-pre-wrap break-words px-3 py-2 align-top">{cell ?? <span className="italic text-muted-foreground">NULL</span>}</td>)}</tr>)}</tbody>
          </table>
          {rows.length === 0 && <p className="p-3 text-muted-foreground">{result.rows.length ? '没有匹配的行。' : '表中暂无数据。'}</p>}
        </div>
      </>}
    </> : <p>当前库没有可查看的表，请核对迁移状态和读表授权。</p>}
  </section>;
}
