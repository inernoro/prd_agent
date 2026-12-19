import { AlertTriangle, ArrowRight, ChevronRight, FileText, Globe, KeyRound, MoreHorizontal, Pencil, Plus, Power, RotateCw, Server, Trash2, Zap, Download, Activity } from 'lucide-react';
import { useState } from 'react';
import { a3Api, fmtCalls, type ConsoleProvider } from './api';
import { Dot, Drawer, LoadState, Menu, PageHead, Sec, Seg, Tag, UpstreamTabs, useLoad, useQuery } from './kit';
import { ProviderTestDrawer, ReplaceKeyDrawer, RotationDrawer } from './KeyFlow';

const VERIFY_TONE = { ok: 'ok', err: 'err', unreadable: 'err', missing: 'warn' } as const;

export function ProvidersPage() {
  const q = useQuery();
  const { data, error } = useLoad<ConsoleProvider[]>(() => a3Api.providers());
  const [filter, setFilter] = useState<'all' | 'attn' | 'off'>('all');
  const [menu, setMenu] = useState<{ el: HTMLElement; p: ConsoleProvider } | null>(null);
  const open = q.get('open');
  if (!data) return <div className="a3-page"><LoadState error={error} /></div>;
  const bad = data.filter(p => p.verify.state !== 'ok');
  const alert = data.find(p => p.verify.state === 'err');
  const rows = data.filter(p => filter === 'all' || (filter === 'attn' && p.verify.state !== 'ok'));
  const close = () => q.set({ open: null, tab: null, rt: null, frozen: null });
  const byId = (id: string) => data.find(p => p.id === id);

  return (
    <div className="a3-page" data-a3="providers-page" data-ready="true">
      <PageHead title="供应方"
        meta={<><span><b>{data.length}</b> 个供应方</span><span><b>{data.length - bad.length}</b> 把密钥验证通过</span><span className="a3-err"><b style={{ color: 'inherit' }}>{bad.length}</b> 把需要处理</span><span>每 30 分钟自动验证</span></>}
        actions={<><button type="button" className="a3-btn is-ghost"><Globe className="a3-ic-sm" />网络诊断</button><button type="button" className="a3-btn"><Zap className="a3-ic-sm" />验证全部密钥</button><button type="button" className="a3-btn is-primary"><Plus className="a3-ic-sm" />添加供应方</button></>} />
      <UpstreamTabs active="providers" />
      {alert ? (
        <div className="a3-notice is-err" role="status" data-a3="notice-key"><AlertTriangle className="a3-ic" />
          <span className="a3-grow"><b>{alert.name}</b> 的密钥从 16:02 起被上游拒绝（403），{alert.models} 个型号受影响。替换后会先验证，再自动测试调用量最高的型号。</span>
          <a className="a3-link is-sub" href="#/logs?status=failed">查看失败请求</a>
          <button type="button" className="a3-link" data-a3="notice-replace" onClick={() => q.set({ open: `replace-${alert.id}` })}>替换密钥<ArrowRight className="a3-ic-sm" /></button>
        </div>
      ) : null}
      <div className="a3-toolbar">
        <label className="a3-search"><svg className="a3-ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg><input placeholder="搜索供应方或 API 地址" aria-label="搜索供应方" /><span className="a3-kbd">/</span></label>
        <Seg label="状态" value={filter} onChange={setFilter} items={[{ key: 'all', label: '全部', n: data.length }, { key: 'attn', label: '需处理', n: bad.length }, { key: 'off', label: '已停用', n: 0 }]} />
        <span className="a3-end">密钥只显示头尾指纹，完整密钥不会下发到浏览器</span>
      </div>
      <div className="a3-table-wrap">
        <table className="a3-table is-tall">
          <colgroup><col style={{ width: '22%' }} /><col style={{ width: '15%' }} /><col style={{ width: '19%' }} /><col style={{ width: '12%' }} /><col style={{ width: '10%' }} /><col style={{ width: '9%' }} /><col style={{ width: 236 }} /></colgroup>
          <thead><tr><th>供应方</th><th>通讯密钥</th><th>最近验证</th><th>型号</th><th className="a3-r">24 小时调用</th><th>状态</th><th /></tr></thead>
          <tbody>
            {rows.map(p => {
              const primary = p.keyFingerprint ? '替换密钥' : p.keyStatus === 'unreadable' ? '重新录入' : '填写密钥';
              return (
                <tr key={p.id} className={`a3-row${open === `pv-${p.id}` ? ' is-open' : ''}`} data-a3="provider-row" data-id={p.id} onClick={() => q.set({ open: `pv-${p.id}` })}>
                  <td><div className="a3-cell2" style={{ alignItems: 'center' }}><span className={`a3-pv is-${p.tone}`}>{p.letter}</span><span className="a3-main">{p.name}</span><span className="a3-sub a3-mono">{p.host}</span></div></td>
                  <td>{p.keyFingerprint ? <div className="a3-vcell"><span className="a3-mono-main" data-a3="fingerprint">{p.keyFingerprint}</span><small>{p.keyRecordedAt} 录入</small></div> : p.keyStatus === 'unreadable' ? <Tag tone="err">无法解密</Tag> : <Tag tone="warn">未配置</Tag>}</td>
                  <td><div className="a3-vcell"><span className="a3-st"><Dot tone={VERIFY_TONE[p.verify.state]} /><span className={p.verify.state === 'ok' ? '' : p.verify.state === 'missing' ? 'a3-warn' : 'a3-err'}>{p.verify.text}</span></span><small>{[p.verify.at, p.verify.ms ? `${p.verify.ms} ms` : null].filter(Boolean).join(' · ')}</small></div></td>
                  <td>{p.ownKeyModels ? <div className="a3-vcell"><span className="a3-num">{p.models} 个型号</span><small>{p.ownKeyModels} 个用专属密钥</small></div> : <span className="a3-num">{p.models} 个型号</span>}</td>
                  <td className="a3-r">{p.calls24h ? <div className="a3-vcell"><span className="a3-num">{fmtCalls(p.calls24h)} 次</span><small>成功率 {p.successRate24h}%</small></div> : <span className="a3-t3">{p.calls24h === 0 ? '0' : '—'}</span>}</td>
                  <td>{p.status === 'err' ? <span className="a3-st"><Dot tone="err" /><span className="a3-err">调用异常</span></span> : p.status === 'new' ? <span className="a3-t3">待配置</span> : <span className="a3-t2">启用</span>}</td>
                  <td className="a3-acts" onClick={e => e.stopPropagation()}><span className="is-always">
                    <button type="button" className="a3-btn is-ghost is-sm" data-a3="provider-test" onClick={() => q.set({ open: `test-${p.id}` })}><Zap className="a3-ic-sm" />测试</button>
                    <button type="button" className="a3-btn is-sm" data-a3="provider-replace" onClick={() => q.set({ open: `replace-${p.id}` })}><KeyRound className="a3-ic-sm" />{primary}</button>
                    <button type="button" className="a3-iconbtn is-sm" aria-label="更多操作" onClick={e => setMenu({ el: e.currentTarget, p })}><MoreHorizontal className="a3-ic-sm" /></button>
                  </span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="a3-help" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
        <a href="#/models"><RotateCw className="a3-ic" /><span><b>批量替换模型专属密钥</b><small>按供应方或勾选的型号一次替换，同样先验证、再自动测试</small></span><ChevronRight className="a3-ic-sm a3-go" /></a>
        <a href="#/audits"><FileText className="a3-ic" /><span><b>密钥轮换记录</b><small>谁在什么时候换了哪把密钥、换完的测试结果</small></span><ChevronRight className="a3-ic-sm a3-go" /></a>
      </div>

      {menu ? (
        <Menu anchor={menu.el} onClose={() => setMenu(null)}>
          <button type="button"><Pencil className="a3-ic-sm" />编辑连接</button><button type="button"><Globe className="a3-ic-sm" />网络诊断</button><button type="button"><Download className="a3-ic-sm" />从上游导入型号</button>
          <button type="button"><Activity className="a3-ic-sm" />查看失败请求</button><button type="button"><Server className="a3-ic-sm" />出口线路设置</button>
          <hr /><button type="button"><Power className="a3-ic-sm" />停用</button><button type="button" className="is-danger"><Trash2 className="a3-ic-sm" />删除供应方</button>
        </Menu>
      ) : null}

      {open?.startsWith('pv-') && byId(open.slice(3)) ? <ProviderDrawer p={byId(open.slice(3))!} tab={q.get('tab') ?? 'key'} onTab={t => q.set({ tab: t === 'key' ? null : t })} onClose={close} onReplace={() => q.set({ open: `replace-${open.slice(3)}`, tab: null })} onTest={() => q.set({ open: `test-${open.slice(3)}`, tab: null })} /> : null}
      {open?.startsWith('test-') && byId(open.slice(5)) ? <ProviderTestDrawer provider={byId(open.slice(5))!} onClose={close} onReplace={() => q.set({ open: `replace-${open.slice(5)}` })} /> : null}
      {open === 'replace-fail' ? <ReplaceKeyDrawer provider={byId('openrouter')!} scenario="fail" onClose={close} onSaved={() => undefined} /> : null}
      {open?.startsWith('replace-') && open !== 'replace-fail' && byId(open.slice(8)) ? <ReplaceKeyDrawer provider={byId(open.slice(8))!} scenario="ok" onClose={close} onSaved={id => q.set({ open: 'rotation', rt: id })} /> : null}
      {open === 'rotation' ? <RotationDrawer testId={q.get('rt') ?? 'rt-live'} frozen={q.get('frozen') === '1'} onClose={close} onReplaceModelKey={id => { location.hash = `#/models?open=key-${id}`; }} /> : null}
    </div>
  );
}

function ProviderDrawer({ p, tab, onTab, onClose, onReplace, onTest }: { p: ConsoleProvider; tab: string; onTab: (t: string) => void; onClose: () => void; onReplace: () => void; onTest: () => void }) {
  return (
    <Drawer title={p.name} idline={<span className="a3-mono">{p.host}</span>} tabs={[{ key: 'key', label: '密钥' }, { key: 'conn', label: '连接' }, { key: 'mdl', label: '型号' }]} tab={tab} onTab={onTab} onClose={onClose} testid="provider-drawer"
      footer={<><button type="button" className="a3-btn is-ghost is-danger"><Trash2 className="a3-ic-sm" />删除密钥</button><span className="a3-sp" /><button type="button" className="a3-btn" onClick={onTest}><Zap className="a3-ic-sm" />测试</button><button type="button" className="a3-btn" onClick={onReplace}><KeyRound className="a3-ic-sm" />{p.keyFingerprint ? '替换密钥' : '填写密钥'}</button></>}>
      {tab === 'key' ? <>
        <Sec title="当前密钥" action={<button type="button" className="a3-link is-accent" onClick={onReplace}>{p.keyFingerprint ? '替换' : '填写'}</button>}>
          <dl className="a3-kv"><dt>指纹</dt><dd className="a3-mono-main">{p.keyFingerprint ?? (p.keyStatus === 'unreadable' ? '密文存在但无法解密' : '未配置')}</dd>
            <dt>录入</dt><dd>{p.keyRecordedAt ? `${p.keyRecordedAt} · ${p.keyRecordedBy}` : '—'}</dd>
            <dt>最近验证</dt><dd><span className="a3-st"><Dot tone={VERIFY_TONE[p.verify.state]} />{p.verify.text}</span>{p.verify.at ? <><span className="a3-gap" /><span className="a3-t3 a3-small">{p.verify.at}</span></> : null}</dd>
            <dt>影响范围</dt><dd>{p.models} 个型号继承此密钥{p.ownKeyModels ? `，${p.ownKeyModels} 个用专属密钥` : ''}</dd></dl>
        </Sec>
        <Sec title="轮换记录" action={<a className="a3-link is-accent" href="#/audits">操作审计</a>}>
          {p.keyHistory.length ? p.keyHistory.map(h => <div className="a3-line-item" key={h.fingerprint}><Dot tone={h.to ? 'off' : 'ok'} /><span className="a3-grow"><span className="a3-mono">{h.fingerprint}</span><span className="a3-gap" /><span className={h.to ? 'a3-t3' : 'a3-t2'}>{h.note}</span></span><span className="a3-t3 a3-small">{h.to ? `${h.from} – ${h.to}` : `${h.from} 起`}</span></div>)
            : <p className="a3-hint" style={{ margin: 0 }}>还没有轮换记录。</p>}
          <p className="a3-hint">只记录换过哪把密钥；被替换的旧密钥请在上游后台自行处理。</p>
        </Sec>
        <Sec title="定时验证" action={<Tag tone="ok">已开启</Tag>}><dl className="a3-kv"><dt>频率</dt><dd>每 30 分钟验证一次鉴权与额度（不产生模型调用费用）</dd><dt>失败时</dt><dd>连续 2 次失败通知 Owner 与 Admin</dd></dl></Sec>
      </> : null}
      {tab === 'conn' ? <Sec><dl className="a3-kv"><dt>类型</dt><dd>OpenAI 兼容</dd><dt>API 地址</dt><dd className="a3-mono-main">https://{p.host}/v1</dd><dt>最大并发</dt><dd>20</dd><dt>出口线路</dt><dd>全局连接 · 部署默认</dd></dl></Sec> : null}
      {tab === 'mdl' ? <Sec title={`${p.models} 个型号`}>{p.ownKeyModels ? [['gpt-5.5', 'sk-proj-…a91c'], ['gpt-image-2', 'sk-proj-…e04d']].map(([m, fp]) => <div className="a3-line-item" key={m}><span className="a3-grow a3-mono-main">{m}</span><span className="a3-mono a3-t3">专属 {fp}</span></div>) : <p className="a3-hint" style={{ margin: 0 }}>全部型号继承供应方密钥。</p>}</Sec> : null}
    </Drawer>
  );
}
