import { useState } from 'react';
import { Activity, ArrowRight, BookOpen, ChevronDown, ChevronRight, Clock, Copy, Download, KeyRound, Link2, MessageSquare, MoreHorizontal, Plus, RefreshCw, RotateCw, Trash2, Users, X } from 'lucide-react';
import { a3Api, type OverviewResponse, type ServiceKey, type ServiceKeysResponse } from './api';
import { Dot, Drawer, HelpLink, LoadState, Menu, PageHead, Sec, Seg, Spark, Tag, useLoad, useQuery } from './kit';

export function OverviewPage() {
  const q = useQuery();
  const range = q.get('range') ?? '24h';
  const { data, error } = useLoad<OverviewResponse>(() => a3Api.overview(range), [range]);
  const [recent, setRecent] = useState<'all' | 'fail'>('all');
  const [dim, setDim] = useState<'caller' | 'model' | 'identity' | 'key'>('caller');
  if (!data) return <div className="a3-page"><LoadState error={error} /></div>;
  const max = Math.max(...data.traffic.map(t => t.ok + t.err));
  const total = data.trust.priced + data.trust.unpriced + data.trust.unreconciled;
  return (
    <div className="a3-page" data-a3="overview-page" data-ready="true">
      <PageHead title="概览" meta={<><span>MAP Internal</span><span>12 月 18 日 00:00 至现在</span><span className="a3-ok">网关运行正常</span></>}
        actions={<><Seg label="统计时间范围" value={range} onChange={v => q.set({ range: v === '24h' ? null : v })} items={[{ key: '24h', label: '24 小时' }, { key: '7d', label: '7 天' }, { key: '30d', label: '30 天' }]} />
          <a className="a3-btn" href="#/logs?status=failed"><Activity className="a3-ic-sm" />排查失败请求</a></>} />
      <section className="a3-kpis" aria-label="调用概况">
        {data.kpis.map(k => (
          <div className="a3-kpi" key={k.key}><div className="a3-label">{k.label}</div><div className="a3-val"><strong>{k.value}</strong>{k.unit ? <span>{k.unit}</span> : null}</div>
            <div className={`a3-delta${k.tone === 'err' ? ' a3-err' : k.tone === 'ok' ? ' a3-ok' : k.tone === 'warn' ? ' a3-warn' : ''}`}>{k.delta}</div><Spark values={k.series} /></div>
        ))}
      </section>
      <div className="a3-ov">
        <section><div className="a3-blk-h"><h2>请求量</h2><span className="a3-legend"><span><i style={{ background: 'color-mix(in srgb, var(--text-primary) 14%, transparent)' }} />成功</span><span><i style={{ background: 'var(--err)' }} />失败</span></span></div>
          <div className="a3-chart" aria-hidden="true">{data.traffic.map((t, i) => <div key={i}><span className="is-ok" style={{ height: `${(t.ok / max) * 100}%` }} />{t.err ? <span className="is-err" style={{ height: `${Math.max(1, (t.err / max) * 220)}%` }} /> : null}</div>)}</div>
          <div className="a3-axis"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>现在</span></div></section>
        <section><div className="a3-blk-h"><h2>需要处理</h2><span className="a3-t3 a3-num">{data.todos.length}</span></div>
          <div className="a3-todo">{data.todos.map(t => <a key={t.title} href={t.to}><Dot tone={t.tone} /><span className="a3-body"><span className="a3-ttl">{t.title}</span><span className="a3-desc">{t.desc}</span></span><span className="a3-when">{t.when}</span></a>)}</div></section>
      </div>
      <div className="a3-ov">
        <section><div className="a3-blk-h"><h2>最近请求</h2>
            <Seg label="筛选" testid="recent-seg" value={recent} onChange={setRecent} items={[{ key: 'all', label: '全部' }, { key: 'fail', label: '失败' }]} />
            <a className="a3-link is-sub" href="#/logs">打开请求记录<ArrowRight className="a3-ic-sm" /></a></div>
          <div className="a3-table-wrap"><table className="a3-table a3-mini">
            <colgroup><col style={{ width: '12%' }} /><col style={{ width: '24%' }} /><col style={{ width: '24%' }} /><col style={{ width: '21%' }} /><col style={{ width: '9%' }} /><col style={{ width: '10%' }} /></colgroup>
            <thead><tr><th>时间</th><th>调用方</th><th>型号</th><th>结果</th><th className="a3-r">耗时</th><th className="a3-r">费用</th></tr></thead>
            <tbody>{data.recent.filter(r => recent === 'all' || !r.ok).map(r => (
              <tr className="a3-row" key={r.time} data-a3="recent-row" data-ok={r.ok}><td className="a3-num a3-t2">{r.time}</td><td className="a3-mono-main">{r.caller}</td><td className="a3-mono-main a3-t2">{r.model}</td>
                <td><span className="a3-st"><Dot tone={r.ok ? 'ok' : 'err'} /><span className={r.ok ? '' : 'a3-err'}>{r.result}</span></span></td><td className="a3-r a3-num a3-t2">{r.ms}</td><td className={`a3-r a3-num ${r.cost === '未知' ? 'a3-warn' : 'a3-t2'}`}>{r.cost}</td></tr>
            ))}</tbody></table></div></section>
        <section><div className="a3-blk-h"><h2>调用分布</h2><Seg label="维度" value={dim} onChange={setDim} items={[{ key: 'caller', label: '调用方' }, { key: 'model', label: '模型' }, { key: 'identity', label: '身份' }, { key: 'key', label: '密钥' }]} /></div>
          {data.distribution[dim].map(d => <div className="a3-dist" key={d.name}><span className={/个/.test(d.name) || dim === 'key' ? 'a3-t2' : 'a3-mono-main'}>{d.name}</span><span className="a3-bar"><i style={{ width: `${d.pct * 2.4}%` }} /></span><span className="a3-t2 a3-num" style={{ textAlign: 'right' }}>{d.pct}%</span></div>)}</section>
      </div>
      <div className="a3-ov">
        <section><div className="a3-blk-h"><h2>费用可信度</h2><a className="a3-link is-sub" href="#/learn">了解口径<ArrowRight className="a3-ic-sm" /></a></div>
          <div className="a3-meter" aria-hidden="true"><i style={{ width: `${(data.trust.priced / total) * 100}%`, background: 'var(--ok)' }} /><i style={{ width: `${(data.trust.unpriced / total) * 100}%`, background: 'var(--warn)' }} /></div>
          <dl className="a3-kv" style={{ gridTemplateColumns: 'auto minmax(0,1fr) auto minmax(0,1fr) auto minmax(0,1fr)', columnGap: 10 }}>
            <dt><span className="a3-st"><Dot tone="ok" />可计价</span></dt><dd className="a3-num">{(data.trust.priced / 1000).toFixed(1)}k 次</dd>
            <dt><span className="a3-st"><Dot tone="warn" />型号未定价</span></dt><dd className="a3-num">{(data.trust.unpriced / 1000).toFixed(1)}k 次</dd>
            <dt><span className="a3-st"><Dot />未对账</span></dt><dd className="a3-num">{(data.trust.unreconciled / 1000).toFixed(1)}k 条</dd></dl></section>
        <section><div className="a3-blk-h"><h2>网关健康状态</h2><a className="a3-link is-sub" href="#/governance">系统运维<ArrowRight className="a3-ic-sm" /></a></div>
          <dl className="a3-kv"><dt>服务连通</dt><dd><span className="a3-st"><Dot tone="ok" />可连接 · 延迟 {data.health.latencyMs} ms</span></dd><dt>运行版本</dt><dd className="a3-mono a3-t2">{data.health.version}</dd>
            <dt>上游</dt><dd>{data.health.upstreams.map(u => <span key={u.name} className="a3-st" style={{ marginRight: 12 }}><Dot tone={u.ok ? 'ok' : 'err'} />{u.name}</span>)}</dd></dl></section>
      </div>
      <div className="a3-help">
        <HelpLink icon={<MessageSquare className="a3-ic a3-t2" />} title="快速接入" desc="三步拿到 Base URL 与密钥" />
        <HelpLink icon={<KeyRound className="a3-ic a3-t2" />} title="创建接入密钥" desc="给新系统发一把限定范围的密钥" />
        <HelpLink icon={<BookOpen className="a3-ic a3-t2" />} title="学习中心" desc="路由、计价与排障的完整说明" />
      </div>
    </div>
  );
}

const KEY_STATE: Record<ServiceKey['status'], { tags: string[] }> = { ok: { tags: ['valid'] }, soon: { tags: ['valid', 'attn'] }, idle: { tags: ['attn'] }, legacy: { tags: ['valid', 'attn'] } };

export function ServiceKeysPage() {
  const q = useQuery();
  const { data, error } = useLoad<ServiceKeysResponse>(() => a3Api.serviceKeys());
  const [filter, setFilter] = useState<'valid' | 'attn' | 'expired' | 'all'>('all');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ el: HTMLElement; k: ServiceKey } | null>(null);
  const open = q.get('open');
  if (!data) return <div className="a3-page"><LoadState error={error} /></div>;
  const rows = data.keys.filter(k => filter === 'all' || KEY_STATE[k.status].tags.includes(filter));
  const current = data.keys.find(k => k.id === open);
  const close = () => q.set({ open: null, tab: null });
  const status = (k: ServiceKey) => {
    if (k.rotation !== '未轮换' && k.status !== 'legacy') return <span className="a3-st"><Dot tone="acc" />轮换中</span>;
    return { ok: <span className="a3-t2">有效</span>, soon: <span className="a3-st"><Dot tone="warn" /><span className="a3-warn">即将过期</span></span>, idle: <span className="a3-st a3-t3"><Dot tone="off" />90 天未用</span>, legacy: <span className="a3-st"><Dot tone="warn" /><span className="a3-warn">待撤销</span></span> }[k.status];
  };
  return (
    <div className="a3-page" data-a3="keys-page" data-ready="true">
      <PageHead title="接入密钥" meta={<><span><b>{data.total}</b> 把密钥</span><span><b>{data.valid}</b> 把有效</span><span><b>{data.external}</b> 个外部身份</span></>}
        actions={<><a className="a3-btn is-ghost" href="#/organization"><Users className="a3-ic-sm" />组织与团队</a><a className="a3-btn is-ghost" href="#/quickstart"><MessageSquare className="a3-ic-sm" />在对话中试用</a><button type="button" className="a3-iconbtn" aria-label="刷新"><RefreshCw className="a3-ic-sm" /></button><button type="button" className="a3-btn is-primary" onClick={() => q.set({ open: 'create' })}><Plus className="a3-ic-sm" />新建密钥</button></>} />
      <div className="a3-cover" aria-label="MAP 生产密钥覆盖"><span>MAP 生产密钥</span>{data.coverage.map(c => <span key={c.label} className="a3-st"><Dot tone={c.ok ? 'ok' : 'warn'} /><span className={c.ok ? '' : 'a3-warn'}>{c.label}{c.ok ? '' : ' 缺失'}</span></span>)}<button type="button" className="a3-inline-act" style={{ marginLeft: 0 }} onClick={() => q.set({ open: 'create' })}>补齐</button></div>
      <details className="a3-legacy" open>
        <summary><ChevronDown className="a3-ic-sm a3-chev" /><Link2 className="a3-ic-sm a3-t2" /><span style={{ flex: 1 }}>旧共享密钥替换中<span className="a3-gap" /><span className="a3-t2">替代密钥已观测 <b style={{ color: 'var(--text-primary)' }}>0 / 1</b> · 还有 <b style={{ color: 'var(--text-primary)' }}>2</b> 个调用方在用 · 尚未设置撤销时间</span></span><button type="button" className="a3-link">设置撤销时间</button></summary>
        <div className="a3-legacy-in">
          <div><div className="a3-steps" style={{ ['--n' as string]: 3 }}><div className="is-cur">替换观察中</div><div>待撤销</div><div>已撤销</div></div>
            <dl className="a3-kv" style={{ marginTop: 14 }}><dt>允许的调用方</dt><dd className="a3-t2">尚未盘点</dd><dt>后继密钥</dt><dd className="a3-mono">gwk_U9om…Bv5Q</dd><dt>最低观测次数</dt><dd>1</dd></dl></div>
          <div className="a3-table-wrap"><table className="a3-table a3-mini" style={{ minWidth: 380 }}><thead><tr><th>最近出现的调用方</th><th>协议</th><th>决定</th><th className="a3-r">最后出现</th></tr></thead>
            <tbody><tr><td className="a3-mono-main">map-legacy-cron</td><td className="a3-t2">OpenAI</td><td><Tag tone="ok">允许</Tag></td><td className="a3-r a3-t2">25 分钟前</td></tr><tr><td className="a3-mono-main">report-sync</td><td className="a3-t2">OpenAI</td><td><Tag>待决定</Tag></td><td className="a3-r a3-t2">2 小时前</td></tr></tbody></table></div>
        </div>
      </details>
      <div className="a3-toolbar">
        <label className="a3-search"><svg className="a3-ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg><input placeholder="搜索名称、客户端或调用用途" aria-label="搜索密钥" /><span className="a3-kbd">/</span></label>
        <Seg label="状态" value={filter} onChange={setFilter} items={[{ key: 'valid', label: '有效', n: data.valid }, { key: 'attn', label: '需处理', n: data.attention }, { key: 'expired', label: '已过期', n: data.expired }, { key: 'all', label: '全部（含历史）', n: data.total }]} />
        <button type="button" className="a3-drop">环境 <b>全部</b><ChevronDown className="a3-ic-sm" /></button><button type="button" className="a3-drop">团队 <b>全部</b><ChevronDown className="a3-ic-sm" /></button><button type="button" className="a3-drop">来源 <b>全部</b><ChevronDown className="a3-ic-sm" /></button>
        <span className="a3-end">最近使用<ChevronDown className="a3-ic-sm" /><button type="button" className="a3-iconbtn is-sm" aria-label="导出"><Download className="a3-ic-sm" /></button></span>
      </div>
      <div className="a3-table-wrap"><table className="a3-table">
        <colgroup><col style={{ width: 56 }} /><col style={{ width: '23%' }} /><col style={{ width: '16%' }} /><col style={{ width: '10%' }} /><col style={{ width: '13%' }} /><col style={{ width: '10%' }} /><col style={{ width: '8%' }} /><col style={{ width: '6%' }} /><col style={{ width: '10%' }} /><col style={{ width: 104 }} /></colgroup>
        <thead><tr><th className="a3-chk"><input type="checkbox" className="a3-cb" aria-label="全选" onChange={e => setPicked(e.target.checked ? new Set(rows.map(k => k.id)) : new Set())} /></th><th>名称</th><th>客户端</th><th>环境</th><th>调用用途</th><th>团队</th><th>最近使用</th><th>过期</th><th>状态</th><th /></tr></thead>
        <tbody>{rows.map(k => (
          <tr key={k.id} className={`a3-row${picked.has(k.id) ? ' is-picked' : ''}${open === k.id ? ' is-open' : ''}`} data-a3="key-row" data-id={k.id} onClick={() => q.set({ open: k.id })}>
            <td className="a3-chk" onClick={e => e.stopPropagation()}><input type="checkbox" className="a3-cb" aria-label={`选择 ${k.name}`} checked={picked.has(k.id)} onChange={() => setPicked(s => { const n = new Set(s); if (n.has(k.id)) n.delete(k.id); else n.add(k.id); return n; })} /></td>
            <td><div className="a3-cell2"><span className="a3-main" style={{ flexShrink: 1 }}>{k.name}</span><span className="a3-sub a3-mono">{k.prefix}</span></div></td>
            <td>{k.client ? <span className="a3-mono-main">{k.client}</span> : <span className="a3-t2">多个调用方共用</span>}</td>
            <td>{k.env ? <><span className="a3-t2">{k.env}</span><span className="a3-t3 a3-small"> · {k.source}</span></> : <span className="a3-t3">—</span>}</td>
            <td>{k.uses.length === 0 ? <span className="a3-t3">未限定</span> : k.uses.length === 1 ? <span className="a3-mono-main">{k.uses[0]}</span> : `${k.uses.length} 个用途`}</td>
            <td className="a3-t2">{k.team}</td><td className="a3-t2">{k.lastUsed}</td>
            <td>{k.status === 'soon' || k.status === 'legacy' ? <span className="a3-warn">{k.expires}</span> : <span className="a3-t2">{k.expires}</span>}</td>
            <td>{status(k)}</td>
            <td className="a3-acts" onClick={e => e.stopPropagation()}><span><button type="button" className="a3-btn is-ghost is-sm" onClick={() => q.set({ open: k.id })}>详情</button><button type="button" className="a3-iconbtn is-sm" aria-label="更多操作" onClick={e => setMenu({ el: e.currentTarget, k })}><MoreHorizontal className="a3-ic-sm" /></button></span></td>
          </tr>
        ))}</tbody></table></div>
      <div className="a3-toolbar" style={{ paddingTop: 14 }}><span className="a3-t3 a3-small">显示 {rows.length} / {data.total}</span><span className="a3-end"><button type="button" className="a3-btn is-sm">加载更多</button></span></div>
      <div className="a3-help" style={{ gridTemplateColumns: 'minmax(0, 1fr)', marginTop: 12 }}><HelpLink icon={<BookOpen className="a3-ic a3-t2" />} title="密钥怎么工作" desc="谁在用这把密钥、轮换到了哪一步、为什么不能直接删除" /></div>

      {menu ? <Menu anchor={menu.el} onClose={() => setMenu(null)}>
        <button type="button" onClick={() => { q.set({ open: menu.k.id }); setMenu(null); }}><KeyRound className="a3-ic-sm" />查看详情</button><button type="button"><RotateCw className="a3-ic-sm" />开始轮换</button><button type="button"><Copy className="a3-ic-sm" />复制密钥 ID</button>
        <button type="button"><Activity className="a3-ic-sm" />查看请求记录</button><button type="button"><Users className="a3-ic-sm" />查看调用方治理</button><hr /><button type="button" className="is-danger"><Trash2 className="a3-ic-sm" />撤销密钥</button>
      </Menu> : null}
      {picked.size ? <div className="a3-bulk" role="toolbar" aria-label="批量操作"><span className="a3-cnt">已选 <b>{picked.size}</b> 把密钥</span><button type="button"><Clock className="a3-ic-sm" />设置过期时间</button><button type="button"><Download className="a3-ic-sm" />导出清单</button><button type="button"><Trash2 className="a3-ic-sm" />撤销</button><span className="a3-vr" /><button type="button" aria-label="取消选择" onClick={() => setPicked(new Set())}><X className="a3-ic-sm" /></button></div> : null}
      {current ? <KeyDrawer k={current} tab={q.get('tab') ?? 'perm'} onTab={t => q.set({ tab: t === 'perm' ? null : t })} onClose={close} /> : null}
      {open === 'create' ? <CreateKeyDrawer onClose={close} /> : null}
    </div>
  );
}

function KeyDrawer({ k, tab, onTab, onClose }: { k: ServiceKey; tab: string; onTab: (t: string) => void; onClose: () => void }) {
  const steps = ['未轮换', '新钥已创建', '等待客户端切换', '已确认切换', '旧钥已撤销'];
  const cur = steps.indexOf(k.rotation);
  const badge = k.rotation !== '未轮换' && k.status !== 'legacy' ? <Tag tone="acc">轮换中 · {k.rotation}</Tag> : { ok: <Tag tone="ok">有效</Tag>, soon: <Tag tone="warn">{k.expires}过期</Tag>, idle: <Tag>90 天未用</Tag>, legacy: <Tag tone="warn">待撤销</Tag> }[k.status];
  return (
    <Drawer title={k.name} badge={badge} idline={<><span className="a3-mono">{k.prefix}</span><button type="button" className="a3-iconbtn is-sm" aria-label="复制密钥 ID"><Copy className="a3-ic-sm" /></button><span className="a3-t2 a3-small">{k.client ?? '多个调用方共用'}</span></>}
      tabs={[{ key: 'perm', label: '权限范围' }, { key: 'rot', label: '轮换与使用' }, { key: 'net', label: '网络与速率' }]} tab={tab} onTab={onTab} onClose={onClose} testid="key-drawer"
      footer={<><button type="button" className="a3-btn is-ghost is-danger"><Trash2 className="a3-ic-sm" />撤销</button><span className="a3-sp" /><a className="a3-btn" href="#/logs"><Activity className="a3-ic-sm" />请求记录</a><button type="button" className="a3-btn"><RotateCw className="a3-ic-sm" />开始轮换</button></>}>
      {tab === 'perm' ? <>
        <Sec><dl className="a3-kv"><dt>工作负载身份</dt><dd className="a3-mono-main">{k.client ?? '多个调用方共用'}</dd><dt>环境</dt><dd>{k.env ?? '—'}</dd><dt>来源系统</dt><dd>{k.source}</dd>
          <dt>入口协议</dt><dd>{k.protocols} 种兼容协议<span className="a3-gap" /><span className="a3-t3 a3-small">普通、流式与路由预检</span></dd><dt>Scope</dt><dd>{k.scopes.map(s => <span key={s} className="a3-tag" style={{ marginRight: 4 }}>{s}</span>)}</dd>
          <dt>团队</dt><dd>{k.team}</dd><dt>创建者</dt><dd>{k.creator}<span className="a3-gap" /><span className="a3-t3 a3-small">{k.createdAt}</span></dd></dl></Sec>
        <Sec title={`调用用途 appCaller · ${k.uses.length}`} action={<button type="button" className="a3-link is-accent">复制全部</button>}>
          {k.uses.length ? k.uses.map(u => <div className="a3-line-item" key={u}><span className="a3-grow a3-mono-main">{u}</span><span className="a3-t3 a3-small">文字对话</span></div>) : <p className="a3-hint" style={{ margin: 0 }}>未限定调用用途，任何调用方都能用这把密钥。</p>}
        </Sec>
      </> : null}
      {tab === 'rot' ? <>
        <Sec title="轮换阶段" action={<span className="a3-t2 a3-small">{k.rotation}</span>}>
          <div className="a3-steps">{steps.map((s, i) => <div key={s} className={i < cur ? 'is-done' : i === cur ? 'is-cur' : ''}>{s}</div>)}</div>
          <p className="a3-hint">新钥创建后，等客户端实际切换并被观测到，再撤销旧钥；全程旧钥仍可用。</p>
        </Sec>
        <Sec><dl className="a3-kv"><dt>最后使用</dt><dd>{k.lastUsed}</dd><dt>过期时间</dt><dd>{k.expires}</dd><dt>14 天调用</dt><dd className="a3-num">8,412</dd></dl>
          <div className="a3-bars" style={{ marginTop: 12 }} aria-hidden="true">{[8, 6, 9, 11, 7, 10, 12, 9, 13, 11, 10, 14, 12, 15].map((v, i) => <i key={i} style={{ height: `${v * 6}%` }} />)}</div></Sec>
      </> : null}
      {tab === 'net' ? <Sec><dl className="a3-kv"><dt>来源 CIDR</dt><dd className="a3-mono-main">{k.cidr}</dd><dt>每分钟上限</dt><dd>{k.rpm}</dd></dl></Sec> : null}
    </Drawer>
  );
}

function CreateKeyDrawer({ onClose }: { onClose: () => void }) {
  const [mode, setMode] = useState('use');
  const [saving, setSaving] = useState(false);
  return (
    <Drawer title="新建接入密钥" tabs={[{ key: 'use', label: '按调用用途' }, { key: 'rotate', label: '轮换已有密钥' }]} tab={mode} onTab={setMode} onClose={onClose} testid="create-key-drawer"
      footer={<><span className="a3-sp" /><button type="button" className="a3-btn" onClick={onClose}>取消</button><button type="button" className="a3-btn is-primary" disabled={saving} onClick={() => setSaving(true)}>{saving ? '正在生成…' : '生成 API Key'}</button></>}>
      {mode === 'use' ? <>
        <Sec><div className="a3-form">
          <label className="a3-field is-full"><span>密钥名称</span><input className="a3-input" placeholder="例如 报表系统 · 生产" /></label>
          <label className="a3-field"><span>调用类型</span><select className="a3-input"><option>文字对话</option><option>图片理解</option><option>图片生成</option><option>向量嵌入</option></select></label>
          <label className="a3-field"><span>调用身份的英文标识</span><input className="a3-input" defaultValue="report-service" /></label>
          <label className="a3-field"><span>环境</span><select className="a3-input" defaultValue="生产"><option>开发</option><option>测试</option><option>预发布</option><option>生产</option></select></label>
          <label className="a3-field"><span>团队</span><select className="a3-input"><option>租户级（不绑定团队）</option><option>平台研发</option><option>MAP 默认团队</option></select></label>
          <label className="a3-field is-full"><span>过期时间</span><select className="a3-input"><option>90 天后 · 2027/03/18</option><option>30 天后</option><option>不过期</option></select></label></div>
          <p className="a3-hint">会自动生成调用用途 <span className="a3-mono">report-service-chat</span>，并允许四种兼容协议的普通、流式调用与路由预检。完整密钥只在生成后显示一次。</p></Sec>
        <Sec title="高级权限与安全设置"><dl className="a3-kv"><dt>Scope</dt><dd><span className="a3-tag">invoke</span> <span className="a3-tag">route:read</span></dd><dt>来源 CIDR</dt><dd className="a3-t3">不限</dd><dt>每分钟上限</dt><dd className="a3-t3">不限速</dd></dl></Sec>
      </> : <Sec><label className="a3-field"><span>选择要轮换的密钥</span><select className="a3-input"><option>MAP 内部 Agent 快速接入</option><option>MAP runtime 生产</option></select></label><p className="a3-hint">新密钥沿用旧钥的调用用途与权限。</p></Sec>}
    </Drawer>
  );
}

export { ChevronRight };
