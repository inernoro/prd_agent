import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, LockKeyhole, RefreshCw } from 'lucide-react';
import type { ResultView } from '../lib/monitorCenter';
import { BusinessResults } from '../pages/status/BusinessResults';
import { ResultEventDetail } from '../pages/status/ResultEventDetail';
import './reader.css';

const event = new URLSearchParams(location.search).get('resultEvent');
type State = { summary: ResultView; now: number } | 'loading' | 'locked' | 'error' | 'other';
const labels = {
  loading: ['正在读取业务交付记录', ''],
  locked: ['需要重新确认查看权限', '当前没有有效的只读授权。CDS 恢复后，重新登录即可回到这个地址。'],
  error: ['暂时读不到监控记录', '请检查独立读取服务和结果目录。页面会自动重试。'],
  other: ['这条链接需要完整的监控中心', '已保留原地址。CDS 恢复后，刷新即可查看原记录。'],
};

function MonitorReader() {
  const [state, set] = useState<State>('loading');
  useEffect(() => {
    let refresh: number, expiry: number, active: AbortController | undefined;
    const reset = () => {
      window.clearTimeout(refresh);
      window.clearTimeout(expiry);
      active?.abort();
    };
    const load = async () => {
      if (document.hidden) return;
      const query = new URLSearchParams(location.search);
      if ([...query.keys()].some(k => k !== 'resultEvent') || query.getAll('resultEvent').length > 1 ||
        (event !== null && !/^[a-f0-9]{32}$/.test(event))) return set('other');
      const request = active = new AbortController();
      const started = performance.now();
      const timeout = window.setTimeout(() => request.abort(), 4000);
      try {
        const res = await fetch('/status/_reader/view' + location.search, { cache: 'no-store', signal: request.signal });
        if (request !== active) return;
        if (!res.ok) return set(res.status === 403 ? 'locked' : 'error');
        const summary: ResultView & { remainingMs: number } = await res.json();
        if (request !== active) return;
        const valid = summary.remainingMs - (performance.now() - started);
        if (!(valid > 0)) return set('locked');
        window.clearTimeout(expiry);
        expiry = window.setTimeout(() => set('locked'), valid);
        set({ summary, now: Date.now() });
      } catch {
        if (active === request) set('error');
      } finally {
        window.clearTimeout(timeout);
        if (active === request) refresh = window.setTimeout(load, 4000);
      }
    };
    const suspend = () => { reset(); active = undefined; set('loading'); };
    const visible = () => { suspend(); if (!document.hidden) void load(); };
    void load();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', visible);
    return () => {
      reset();
      active = undefined;
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', visible);
    };
  }, []);
  const at = typeof state === 'object' ? state.now : null;
  return <>
    <header className="reader-heading">
      <div><Activity aria-hidden size={23}/><strong>监控中心</strong><span>只读</span></div>
      <button type="button" onClick={() => location.reload()}><RefreshCw size={22} aria-hidden/>刷新</button>
    </header>
    <main className="reader-main">
      {typeof state === 'string' ? <section className="reader-message" role="status">
        {state === 'locked' && <LockKeyhole size={24} aria-hidden/>}
        <h1>{labels[state][0]}</h1><p>{labels[state][1]}</p>
      </section> : event ? <ResultEventDetail eventId={event} summary={state.summary} now={state.now}
        onBack={() => location.assign('/status')}/> : state.summary.results?.length || state.summary.resultsIssue
        ? <BusinessResults summary={state.summary} now={state.now}/> : <section className="reader-message">
          <h1>尚未收到这个项目的交付记录</h1><p>请核对业务自检是否已经上报最终结果。</p>
        </section>}
      <aside className="reader-state"><b>CDS 暂时无法连接</b>
        {at && <time>读取于 {new Date(at).toLocaleTimeString('zh-CN', { hour12: false })}</time>}
        <p>独立页面每 4 秒读取一次记录。CDS 恢复后，点「刷新」回到完整监控中心。</p>
      </aside>
    </main>
  </>;
}
createRoot(document.getElementById('root')!).render(<MonitorReader/>);
