import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, ChevronDown, Clock, Columns3, Copy, Download, Layers, MoreHorizontal, Pencil, Plus, Power, RefreshCw, Server, Trash2, Upload, Wallet, Zap, Activity, KeyRound, X } from 'lucide-react';
import { a3Api, fmtCalls, fmtPrice, type ConsoleModel, type ConsoleProvider, type ModelsResponse } from './api';
import { Dot, Drawer, LoadState, Menu, PageHead, Sec, Seg, Tag, UpstreamTabs, useLoad, useQuery } from './kit';
import { ModelTestPane, ReplaceKeyDrawer, RotationDrawer } from './KeyFlow';

type Status = 'all' | 'on' | 'unpriced' | 'pending' | 'off';
const matches = (m: ConsoleModel, s: Status) => s === 'all' || (s === 'on' && m.enabled) || (s === 'off' && !m.enabled) || (s === 'unpriced' && !m.price) || (s === 'pending' && m.authority === 'pending');

function PriceCell({ m, onFill }: { m: ConsoleModel; onFill: () => void }) {
  const p = fmtPrice(m.price);
  if (!p) return <><Tag tone="warn">未定价</Tag><button type="button" className="a3-inline-act" onClick={e => { e.stopPropagation(); onFill(); }}>补价</button></>;
  return (
    <span className="a3-num a3-price">{p.text}<i>/</i>{p.per === '次' || p.per === '—' ? <span className={p.per === '—' ? 'a3-t3' : 'a3-t2'}>{p.per}</span> : p.per}
      {m.priceStaleDays ? <span className="a3-stale" title={`${m.priceSource} · ${m.priceStaleDays} 天未复核`}><Clock className="a3-ic-sm" /></span> : null}
    </span>
  );
}
function StatusCell({ m }: { m: ConsoleModel }) {
  if (m.alert) return <span className="a3-st"><Dot tone="err" /><span className="a3-err">{m.alert}</span></span>;
  if (!m.enabled) return <span className="a3-st a3-t3"><Dot tone="off" />已停用</span>;
  return <span className="a3-t2">启用</span>;
}
const tail = (fp: string | null) => (fp ? `…${fp.split('…').pop()}` : '—');

export function ModelsPage() {
  const q = useQuery();
  const { data, error } = useLoad<ModelsResponse>(() => a3Api.models());
  const status = (q.get('status') as Status) ?? 'all';
  const search = q.get('q') ?? '';
  const open = q.get('open');
  const tab = q.get('tab') ?? 'cfg';
  const [picked, setPicked] = useState<Set<string>>(() => new Set((q.get('pick') ?? '').split(',').filter(Boolean)));
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ el: HTMLElement; m: ConsoleModel } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') { e.preventDefault(); searchRef.current?.focus(); } };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    const id = q.get('menu');
    if (!id || !data) return;
    const el = document.querySelector<HTMLElement>(`[data-a3="model-row"][data-id="${CSS.escape(id)}"] [data-a3="row-more"]`);
    const m = data.models.find(x => x.id === id);
    if (el && m) setMenu({ el, m });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  const visible = useMemo(() => (data?.models ?? []).filter(m => matches(m, status) && (!search || `${m.name ?? ''} ${m.modelName}`.toLowerCase().includes(search.toLowerCase()))), [data, status, search]);
  if (!data) return <div className="a3-page"><LoadState error={error} /></div>;
  const counts = { all: data.total, on: data.enabled, unpriced: data.unpriced, pending: data.pending, off: data.disabled };
  const current = open ? data.models.find(m => m.id === open) : undefined;
  const toggle = (id: string) => setPicked(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const openModel = (id: string, t = 'cfg') => q.set({ open: id, tab: t === 'cfg' ? null : t });
  const close = () => q.set({ open: null, tab: null, rt: null });

  return (
    <div className="a3-page" data-a3="models-page" data-ready="true">
      <PageHead title="上游模型"
        meta={<><span><b>{data.total}</b> 个型号</span><span>来自 <b>{data.providers}</b> 个供应方</span><span><b>{data.enabled}</b> 个启用</span><span>最近同步 {data.syncedAt}</span></>}
        actions={<><button type="button" className="a3-btn is-ghost"><RefreshCw className="a3-ic-sm" />同步上游</button><button type="button" className="a3-btn"><Upload className="a3-ic-sm" />导入价格表</button><button type="button" className="a3-btn is-primary" data-a3="add-model" onClick={() => q.set({ open: 'create' })}><Plus className="a3-ic-sm" />添加模型</button></>} />
      <UpstreamTabs active="models" />
      <div className="a3-notice" role="status" data-a3="notice-unpriced"><AlertTriangle className="a3-ic" /><span className="a3-grow"><b>{data.unpriced}</b> 个型号还没有价格，它们的调用费用会记为“未知”，不计入预算与限额。</span>
        <button type="button" className="a3-link is-sub">导入价格表</button><button type="button" className="a3-link" data-a3="only-unpriced" onClick={() => q.set({ status: 'unpriced' })}>只看未定价<ArrowRight className="a3-ic-sm" /></button></div>
      <div className="a3-toolbar">
        <label className="a3-search" data-a3="search"><svg className="a3-ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input ref={searchRef} value={search} onChange={e => q.set({ q: e.target.value })} placeholder="搜索型号、显示名或上游标识" aria-label="搜索型号" /><span className="a3-kbd">/</span></label>
        <Seg<Status> label="状态" testid="status-seg" value={status} onChange={v => q.set({ status: v === 'all' ? null : v })}
          items={[{ key: 'all', label: '全部', n: counts.all }, { key: 'on', label: '启用', n: counts.on }, { key: 'unpriced', label: '未定价', n: counts.unpriced }, { key: 'pending', label: '待导入', n: counts.pending }, { key: 'off', label: '已停用', n: counts.off }]} />
        <button type="button" className="a3-drop">供应方 <b>全部</b><ChevronDown className="a3-ic-sm" /></button>
        <button type="button" className="a3-drop">能力 <b>全部</b><ChevronDown className="a3-ic-sm" /></button>
        <button type="button" className="a3-drop">密钥 <b>全部</b><ChevronDown className="a3-ic-sm" /></button>
        <span className="a3-end"><button type="button" className="a3-drop" title="分组方式">分组 <b>供应方</b><ChevronDown className="a3-ic-sm" /></button><button type="button" className="a3-iconbtn is-sm" aria-label="显示列"><Columns3 className="a3-ic-sm" /></button><button type="button" className="a3-iconbtn is-sm" aria-label="导出"><Download className="a3-ic-sm" /></button></span>
      </div>
      <div className="a3-table-wrap">
        <table className="a3-table">
          <colgroup><col style={{ width: 56 }} /><col style={{ width: '26%' }} /><col style={{ width: '17%' }} /><col style={{ width: '8%' }} /><col style={{ width: '14%' }} /><col style={{ width: '10%' }} /><col style={{ width: '8%' }} /><col style={{ width: '12%' }} /><col style={{ width: 104 }} /></colgroup>
          <thead><tr><th className="a3-chk"><input type="checkbox" className="a3-cb" aria-label="全选" checked={visible.length > 0 && visible.every(m => picked.has(m.id))} onChange={e => setPicked(e.target.checked ? new Set(visible.map(m => m.id)) : new Set())} /></th>
            <th>型号</th><th>能力</th><th>协议</th><th>价格 · 每百万 tokens</th><th>密钥</th><th className="a3-r">7 天调用</th><th>状态</th><th /></tr></thead>
          <tbody>
            {data.groups.map(g => {
              const rows = visible.filter(m => m.provider === g.provider);
              const isOpen = !collapsed.has(g.provider);
              return [
                <tr key={g.provider} className="a3-grp" aria-expanded={isOpen} data-a3="group" data-provider={g.provider} onClick={() => setCollapsed(s => { const n = new Set(s); if (n.has(g.provider)) n.delete(g.provider); else n.add(g.provider); return n; })}>
                  <td colSpan={9}><div className="a3-grp-in"><ChevronDown className="a3-ic-sm a3-chev" /><span className={`a3-pv is-${g.tone}`}>{g.letter}</span><span className="a3-grp-name">{g.provider}</span>
                    <span className="a3-grp-meta"><span>{g.modelCount} 个型号</span><span>密钥已配置</span>{g.lastCall ? <span>最近调用 {g.lastCall}</span> : null}</span>
                    {g.alert ? <Tag tone="err">{g.alert}</Tag> : null}
                    <span className="a3-grp-acts" onClick={e => e.stopPropagation()}><button type="button" className="a3-btn is-ghost is-sm"><Download className="a3-ic-sm" />从上游导入</button><a className="a3-btn is-ghost is-sm" href="#/platforms">供应方设置</a></span></div></td>
                </tr>,
                ...(isOpen ? rows.map(m => (
                  <tr key={m.id} className={`a3-row${picked.has(m.id) ? ' is-picked' : ''}${open === m.id ? ' is-open' : ''}`} data-a3="model-row" data-id={m.id} onClick={() => openModel(m.id)}>
                    <td className="a3-chk" onClick={e => e.stopPropagation()}><input type="checkbox" className="a3-cb" aria-label={`选择 ${m.modelName}`} checked={picked.has(m.id)} onChange={() => toggle(m.id)} /></td>
                    <td><div className="a3-cell2">{m.name ? <><span className="a3-main">{m.name}</span><span className="a3-sub a3-mono">{m.modelName}</span></> : <span className="a3-main a3-mono-main">{m.modelName}</span>}{m.authority === 'pending' ? <Tag tone="warn">待导入</Tag> : null}</div></td>
                    <td className="a3-t2">{m.capabilities.slice(0, 3).join('、')}{m.capabilities.length > 3 ? ` +${m.capabilities.length - 3}` : ''}</td>
                    <td>{m.protocol ?? <span className="a3-t3">继承</span>}</td>
                    <td><PriceCell m={m} onFill={() => openModel(m.id)} /></td>
                    <td><span className={m.keyMode === 'own' ? 'a3-t2' : 'a3-t3'}>{m.keyMode === 'own' ? '专属' : '继承'}</span><span className="a3-mono a3-t3"> {tail(m.keyFingerprint)}</span></td>
                    <td className="a3-r a3-num">{fmtCalls(m.calls7d)}</td>
                    <td><StatusCell m={m} /></td>
                    <td className="a3-acts" onClick={e => e.stopPropagation()}><span>
                      <button type="button" className="a3-btn is-ghost is-sm" onClick={() => openModel(m.id)}>{m.authority === 'pending' ? '导入' : '编辑'}</button>
                      <button type="button" className="a3-iconbtn is-sm" aria-label="更多操作" data-a3="row-more" onClick={e => setMenu({ el: e.currentTarget, m })}><MoreHorizontal className="a3-ic-sm" /></button>
                    </span></td>
                  </tr>
                )) : []),
                ...(isOpen && g.hiddenCount && status === 'all' && !search ? [<tr key={`${g.provider}-more`} className="a3-more-row"><td /><td colSpan={8}><button type="button" className="a3-link is-sub"><ChevronDown className="a3-ic-sm" />显示其余 {g.hiddenCount} 个型号</button></td></tr>] : []),
              ];
            })}
            {visible.length === 0 ? <tr><td colSpan={9} className="a3-t2" style={{ height: 120, textAlign: 'center' }}>没有符合条件的型号。<button type="button" className="a3-inline-act" onClick={() => q.set({ status: null, q: null })}>清除筛选</button></td></tr> : null}
          </tbody>
        </table>
      </div>
      <div style={{ height: 96 }} />

      {menu ? (
        <Menu anchor={menu.el} onClose={() => setMenu(null)}>
          <button type="button" onClick={() => { openModel(menu.m.id); setMenu(null); }}><Pencil className="a3-ic-sm" />编辑配置</button>
          <button type="button" onClick={() => { openModel(menu.m.id); setMenu(null); }}><Wallet className="a3-ic-sm" />补充价格</button>
          <button type="button" onClick={() => { q.set({ open: `key-${menu.m.id}` }); setMenu(null); }}><KeyRound className="a3-ic-sm" />更新模型密钥</button>
          <button type="button" onClick={() => { location.hash = '#/logs'; }}><Activity className="a3-ic-sm" />查看请求记录</button>
          <button type="button" onClick={() => { location.hash = '#/logical-models'; }}><Layers className="a3-ic-sm" />查看公开模型</button>
          <button type="button" onClick={() => setMenu(null)}><Copy className="a3-ic-sm" />复制型号标识</button>
          <hr />
          <button type="button" onClick={() => setMenu(null)}><Power className="a3-ic-sm" />{menu.m.enabled ? '停用' : '启用'}</button>
          <button type="button" className="is-danger" data-a3="menu-delete" onClick={() => setMenu(null)}><Trash2 className="a3-ic-sm" />删除</button>
        </Menu>
      ) : null}

      {picked.size ? (
        <div className="a3-bulk" role="toolbar" aria-label="批量操作" data-a3="bulk">
          <span className="a3-cnt">已选 <b data-a3="bulk-count">{picked.size}</b> 个型号</span>
          <button type="button"><Wallet className="a3-ic-sm" />批量补价</button><button type="button"><Zap className="a3-ic-sm" />维护能力</button><button type="button"><KeyRound className="a3-ic-sm" />维护密钥</button><button type="button"><Power className="a3-ic-sm" />停用</button>
          <span className="a3-vr" /><button type="button" aria-label="取消选择" data-a3="bulk-clear" onClick={() => setPicked(new Set())}><X className="a3-ic-sm" /></button>
        </div>
      ) : null}

      {current ? <ModelDrawer m={current} tab={tab} onTab={t => openModel(current.id, t)} onClose={close} onKey={() => q.set({ open: `key-${current.id}` })} /> : null}
      {open === 'create' ? <CreateModelDrawer onClose={close} /> : null}
      {open?.startsWith('key-') ? (() => {
        const m = data.models.find(x => x.id === open.slice(4));
        if (!m) return null;
        const pseudo: ConsoleProvider = { id: 'openai', name: `型号 ${m.modelName}`, letter: 'O', tone: 'a', host: 'api.openai.com', keyFingerprint: m.keyMode === 'own' ? m.keyFingerprint : null, keyStatus: 'ok', keyRecordedAt: '2026/10/15', keyRecordedBy: '林舟', verify: { state: 'ok', text: '', at: null, ms: null }, models: 1, ownKeyModels: 0, calls24h: null, successRate24h: null, status: 'on', keyHistory: [] };
        return <ReplaceKeyDrawer provider={pseudo} scenario="ok" onClose={close} onSaved={id => q.set({ open: 'rotation', rt: id })} />;
      })() : null}
      {open === 'rotation' ? <RotationDrawer testId={q.get('rt') ?? 'rt-live'} onClose={close} onReplaceModelKey={id => q.set({ open: `key-${id}`, rt: null })} /> : null}
    </div>
  );
}

function ModelDrawer({ m, tab, onTab, onClose, onKey }: { m: ConsoleModel; tab: string; onTab: (t: string) => void; onClose: () => void; onKey: () => void }) {
  const p = m.price;
  const publicName = m.publicModels[0] ?? m.modelName.split('/').pop() ?? m.modelName;
  return (
    <Drawer title={m.name ?? m.modelName} testid="model-drawer"
      badge={!m.enabled ? <Tag>已停用</Tag> : m.alert ? <Tag tone="err">异常</Tag> : <Tag tone="ok">启用</Tag>}
      idline={<><span className="a3-mono">{m.modelName}</span><button type="button" className="a3-iconbtn is-sm" aria-label="复制标识"><Copy className="a3-ic-sm" /></button><span className={`a3-pv is-${m.provider === 'OpenAI' ? 'a' : 'b'}`} style={{ width: 16, height: 16 }}>{m.provider[0]}</span><span className="a3-t2 a3-small">{m.provider}</span></>}
      tabs={[{ key: 'cfg', label: '配置' }, { key: 'use', label: '使用情况' }, { key: 'test', label: '测试' }, { key: 'hist', label: '变更记录' }]} tab={tab} onTab={onTab} onClose={onClose}
      footer={<><button type="button" className="a3-btn is-ghost is-danger"><Trash2 className="a3-ic-sm" />删除</button><span className="a3-sp" />
        {m.authority === 'pending' ? <button type="button" className="a3-btn"><Download className="a3-ic-sm" />导入到平台</button> : null}
        <button type="button" className="a3-btn"><Power className="a3-ic-sm" />{m.enabled ? '停用' : '启用'}</button><button type="button" className="a3-btn"><Pencil className="a3-ic-sm" />编辑</button></>}>
      {tab === 'cfg' ? <>
        <Sec title="路由" action={<a className="a3-link is-accent" href="#/platforms">查看供应方</a>}>
          <div className="a3-route"><span className="a3-node"><Layers className="a3-ic-sm" /><span className="a3-mono">{publicName}</span></span><ArrowRight className="a3-ic-sm" /><span className="a3-node"><Server className="a3-ic-sm" />{m.provider}</span><ArrowRight className="a3-ic-sm" /><span className="a3-node"><span className="a3-mono">{m.modelName}</span></span></div>
          <dl className="a3-kv">
            <dt>调用协议</dt><dd>{m.protocol ?? '继承供应方（OpenAI 兼容）'}</dd>
            <dt>通讯密钥</dt><dd data-a3="model-key">{m.keyMode === 'own' ? '模型专属' : '继承供应方'}<span className="a3-gap" /><span className="a3-mono a3-t2">{m.keyFingerprint}</span><span className="a3-gap" /><button type="button" className="a3-inline-act" style={{ marginLeft: 0 }} onClick={onKey}>{m.keyMode === 'own' ? '替换' : '改用专属密钥'}</button>{m.keyMode === 'own' ? <><span className="a3-gap" /><button type="button" className="a3-inline-act" style={{ marginLeft: 0 }}>清除</button></> : null}</dd>
            <dt>配置来源</dt><dd>{m.authority === 'pending' ? <Tag tone="warn">待导入</Tag> : '网关平台配置'}</dd>
            <dt>最大输出</dt><dd className="a3-t2">不限制</dd>
          </dl>
        </Sec>
        <Sec title="价格 · 每百万 tokens · USD" action={<button type="button" className="a3-link is-accent">编辑价格</button>}>
          <dl className="a3-kv">
            {!p ? <><dt>当前价格</dt><dd><Tag tone="warn">未定价</Tag></dd></> : p.perCall != null ? <><dt>按次价格</dt><dd className="a3-num">${p.perCall.toFixed(2)} / 次</dd></> : <>
              <dt>输入</dt><dd className="a3-num">${(p.input ?? 0).toFixed(2)}</dd><dt>输出</dt><dd className="a3-num">{p.output == null ? <span className="a3-t3">不计价</span> : `$${p.output.toFixed(2)}`}</dd>
              <dt>缓存读取</dt><dd className="a3-num">{p.cachedInput == null ? <span className="a3-t3">按输入全价</span> : `$${p.cachedInput.toFixed(2)}`}</dd></>}
            <dt>来源</dt><dd>{m.priceSource}<span className="a3-gap" />{m.priceStaleDays ? <span className="a3-warn">{m.priceStaleDays} 天未复核</span> : <span className="a3-t2">最近 7 天内核对</span>}</dd>
            <dt>生效范围</dt><dd>覆盖档案价</dd>
          </dl>
        </Sec>
        <Sec title="能力" action={<button type="button" className="a3-link is-accent">编辑</button>}><div className="a3-chips">{m.capabilities.map(c => <span key={c} className="a3-tag">{c}</span>)}</div></Sec>
        {m.imageGen ? (
          <Sec title="图片生成尺寸能力">
            <div className="a3-form"><label className="a3-field"><span>尺寸控制方式</span><select className="a3-input" defaultValue="ratio"><option value="ratio">按宽高比</option><option value="size">按像素尺寸</option></select></label>
              <label className="a3-field"><span>上游字段格式</span><select className="a3-input" defaultValue="aspect_ratio"><option>aspect_ratio</option><option>size</option></select></label></div>
            <p className="a3-hint">支持 1:1 · 3:4 · 4:3 · 16:9；保存后从下一次生图生效。</p>
          </Sec>
        ) : null}
        <Sec title="被公开模型引用" action={<span className="a3-t3 a3-small">{m.publicModels.length}</span>}>
          {m.publicModels.length ? m.publicModels.map(r => <div className="a3-line-item" key={r}><Layers className="a3-ic-sm" /><span className="a3-grow a3-mono-main">{r}</span><span className="a3-t3 a3-small">公开模型</span></div>)
            : <p className="a3-hint" style={{ margin: 0 }}>还没有公开模型引用这个型号，调用方暂时无法使用它。</p>}
        </Sec>
      </> : null}
      {tab === 'use' ? <>
        <Sec><div className="a3-stat"><div><span>7 天调用</span><strong>{fmtCalls(m.calls7d)}</strong></div><div><span>成功率</span><strong>{m.successRate == null ? '—' : `${m.successRate}%`}</strong></div><div><span>P95 耗时</span><strong>{m.p95Ms == null ? '—' : `${(m.p95Ms / 1000).toFixed(1)} s`}</strong></div></div>
          <div className="a3-bars" aria-hidden="true">{[6, 9, 7, 11, 8, 12, 10, 13, 9, 14, 11, 12, 10, 15].map((v, i) => <i key={i} style={{ height: `${v * 6}%` }} />)}</div><p className="a3-hint">按天统计 · 最右为今天</p></Sec>
        <Sec title="主要调用方" action={<a className="a3-link is-accent" href="#/logs">在请求记录中查看</a>}>
          {[['map-emergence', 62], ['map-defect-agent', 23], ['deepaudit', 15]].map(([n, pct]) => <div className="a3-line-item" key={n}><span className="a3-grow a3-mono-main">{n}</span><span className="a3-t2 a3-num">{pct}%</span></div>)}
        </Sec>
      </> : null}
      {tab === 'test' ? <ModelTestPane modelId={m.id} publicName={publicName} provider={m.provider} /> : null}
      {tab === 'hist' ? (
        <Sec>
          {[['修改价格 输入 $4.00 · 输出 $20.00', '林舟 · 10/15'], ['导入到网关平台', '系统 · 09/15'], [`从 ${m.provider} 上游登记`, '林舟 · 09/02']].map(([t, w]) => <div className="a3-line-item" key={t}><span className="a3-grow">{t}</span><span className="a3-t3 a3-small">{w}</span></div>)}
          <a className="a3-link is-accent" style={{ marginTop: 12 }} href="#/audits">在操作审计中查看</a>
        </Sec>
      ) : null}
    </Drawer>
  );
}

function CreateModelDrawer({ onClose }: { onClose: () => void }) {
  const [mode, setMode] = useState('reg');
  const [uses, setUses] = useState<Set<string>>(new Set(['对话', '工具调用']));
  const [saving, setSaving] = useState(false);
  return (
    <Drawer title="添加模型" tabs={[{ key: 'reg', label: '从上游登记' }, { key: 'custom', label: '自定义创建' }]} tab={mode} onTab={setMode} onClose={onClose} testid="create-drawer"
      footer={<><span className="a3-t3 a3-small">保存后会在请求记录里核对第一次调用</span><span className="a3-sp" /><button type="button" className="a3-btn" onClick={onClose}>取消</button><button type="button" className="a3-btn is-primary" disabled={saving} onClick={() => setSaving(true)}>{saving ? '正在登记…' : '登记模型'}</button></>}>
      {mode === 'reg' ? <>
        <Sec>
          <div className="a3-form">
            <label className="a3-field is-full"><span>供应方</span><select className="a3-input" defaultValue="openai"><option value="openai">OpenAI</option><option value="openrouter">OpenRouter</option></select></label>
            <label className="a3-field is-full"><span>上游型号</span><select className="a3-input" defaultValue="gpt-5.7-preview"><option>gpt-5.7-preview</option><option>gpt-5.7-mini</option></select><span className="a3-hint" style={{ margin: 0 }}>已从上游读取 132 个型号，其中 11 个尚未登记。</span></label>
            <label className="a3-field"><span>显示名称（可选）</span><input className="a3-input" placeholder="例如 GPT-5.7 Preview" /></label>
            <label className="a3-field"><span>调用协议</span><select className="a3-input" defaultValue="inherit"><option value="inherit">继承供应方</option><option>OpenAI 兼容</option><option>Anthropic Messages</option></select></label>
            <div className="a3-field is-full"><span>用途</span><div className="a3-chips">{['对话', '工具调用', '代码', '图像输入', '图片生成', '向量'].map(u => <button key={u} type="button" className="a3-chip" aria-pressed={uses.has(u)} onClick={() => setUses(s => { const n = new Set(s); if (n.has(u)) n.delete(u); else n.add(u); return n; })}>{u}</button>)}</div></div>
          </div>
        </Sec>
        <Sec title="价格 · 每百万 tokens" action={<span className="a3-t3 a3-small">可稍后补充</span>}>
          <div className="a3-form"><label className="a3-field"><span>输入</span><input className="a3-input" placeholder="$ 0.00" inputMode="decimal" /></label><label className="a3-field"><span>输出</span><input className="a3-input" placeholder="$ 0.00" inputMode="decimal" /></label>
            <label className="a3-field"><span>币种</span><select className="a3-input" defaultValue="USD"><option>USD</option><option>CNY</option></select></label><label className="a3-field"><span>每次调用（按次计费才填）</span><input className="a3-input" placeholder="不按次计费" /></label></div>
        </Sec>
        <Sec title="更多设置"><dl className="a3-kv"><dt>版本方式</dt><dd>稳定标识，支持后续升级</dd><dt>模型专属密钥</dt><dd className="a3-t2">继承供应方密钥</dd><dt>允许的调用方</dt><dd className="a3-t2">全部调用方</dd><dt>同时发布公开模型</dt><dd><Tag tone="ok">是</Tag><span className="a3-gap" /><span className="a3-mono a3-t2">gpt-5.7-preview</span></dd></dl></Sec>
      </> : (
        <Sec><div className="a3-form">
          <label className="a3-field is-full"><span>上游模型标识</span><input className="a3-input" placeholder="例如 my-finetune-v2" /></label>
          <label className="a3-field"><span>供应方</span><select className="a3-input"><option>OpenAI</option><option>OpenRouter</option></select></label>
          <label className="a3-field"><span>调用协议</span><select className="a3-input"><option>继承供应方</option></select></label>
          <label className="a3-field is-full"><span>备注（可选）</span><input className="a3-input" placeholder="用途、负责人或上线背景" /></label>
        </div></Sec>
      )}
    </Drawer>
  );
}
