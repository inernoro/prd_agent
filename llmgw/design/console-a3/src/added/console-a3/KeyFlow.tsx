import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowRight, Check, KeyRound, RotateCw, X, Zap } from 'lucide-react';
import { a3Api, type ConsoleProvider, type KeyCheckResponse, type ModelTestHistoryItem, type ModelTestResult, type RotationTest } from './api';
import { Dot, Drawer, Sec, Tag, useLoad } from './kit';

function StepIcon({ state }: { state: 'ok' | 'err' | 'skip' }) {
  if (state === 'ok') return <span className="a3-chk-ic is-ok"><Check /></span>;
  if (state === 'err') return <span className="a3-chk-ic is-err"><X /></span>;
  return <span className="a3-chk-ic is-skip" />;
}

/**
 * 替换通讯密钥：粘贴后先验证（不保存），四步全部通过才允许保存。
 * 保存后默认测试「调用量最高的 10 个型号」；不做额外回滚，失败线路交给公开模型的路由策略，旧密钥由用户在上游后台自行处理。
 */
export function ReplaceKeyDrawer({ provider, scenario, onClose, onSaved }: { provider: ConsoleProvider; scenario: 'ok' | 'fail'; onClose: () => void; onSaved: (rotationTestId: string) => void }) {
  const [check, setCheck] = useState<KeyCheckResponse | null>(null);
  const [checking, setChecking] = useState(true);
  const [scope, setScope] = useState<'top' | 'all'>('top');
  const [saving, setSaving] = useState(false);
  const runCheck = () => { setChecking(true); setCheck(null); a3Api.checkKey(provider.id, scenario).then(r => { setCheck(r); setChecking(false); }); };
  useEffect(runCheck, [provider.id, scenario]);
  const fresh = !provider.keyFingerprint;
  const save = async () => {
    if (saving || !check?.passed) return;
    setSaving(true); // 单次锁：提交中不可再点，结果确认前不重复提交
    const r = await a3Api.replaceKey(provider.id, scope);
    onSaved(r.rotationTestId);
  };
  return (
    <Drawer
      title={fresh ? (provider.keyStatus === 'unreadable' ? '重新录入通讯密钥' : '填写通讯密钥') : '替换通讯密钥'}
      idline={<><span className="a3-t2 a3-small">{provider.name}</span><span className="a3-t3 a3-small">· 影响 {provider.models} 个型号{provider.ownKeyModels ? `（${provider.ownKeyModels} 个专属密钥型号不受影响）` : ''}</span></>}
      onClose={onClose} testid="replace-drawer"
      footer={<>
        <span className="a3-t3 a3-small">{check?.passed ? '验证已通过，可以保存' : '全部验证通过后才能保存'}</span><span className="a3-sp" />
        <button type="button" className="a3-btn" onClick={onClose}>取消</button>
        <button type="button" className="a3-btn is-primary" data-a3="save-test" disabled={!check?.passed || saving} onClick={save}>{saving ? '正在保存…' : '保存并开始测试'}</button>
      </>}
    >
      {!fresh ? (
        <Sec title="当前密钥" action={<button type="button" className="a3-link is-accent">轮换记录</button>}>
          <div className="a3-st"><span className="a3-fp">{provider.keyFingerprint}</span><span className="a3-t2 a3-small">{provider.keyRecordedAt} 录入 · {provider.keyRecordedBy}</span></div>
        </Sec>
      ) : null}
      <Sec title="新密钥" action={<button type="button" className="a3-link is-accent" data-a3="repaste" onClick={runCheck}>重新粘贴</button>}>
        <div className="a3-keybox"><span className="a3-grow">{(check?.candidateFingerprint ?? 'sk-…').replace('…', '••••••••••••••••••••')}</span><span className="a3-t3 a3-small" style={{ fontFamily: 'var(--font-sans)' }}>已粘贴</span></div>
        <p className="a3-hint">密钥只在服务端验证并加密保存；页面、日志与审计里只出现头尾指纹{check ? <> <span className="a3-mono">{check.candidateFingerprint}</span></> : null}。</p>
      </Sec>
      <Sec title="保存前验证" action={<span className="a3-t3 a3-small" data-a3="check-sum">{checking ? '验证中…' : `${check?.steps.filter(s => s.state === 'ok').length} / 4 通过 · 用时 ${((check?.elapsedMs ?? 0) / 1000).toFixed(1)} s`}</span>}>
        <div data-a3="check-list">
          {checking ? ['连接上游', '鉴权与额度', '读取型号列表', '试调用'].map(l => <div className="a3-check" key={l}><span className="a3-chk-ic is-skip" /><span className="a3-t3">{l}</span><span className="a3-res a3-t3">等待</span></div>) : check?.steps.map(s => (
            <div className="a3-check" key={s.id} data-step={s.id} data-state={s.state}>
              <StepIcon state={s.state} /><span className={s.state === 'skip' ? 'a3-t3' : ''}>{s.label}</span><span className={`a3-res${s.state === 'err' ? ' a3-err' : ''}`}>{s.result}</span>
              {s.reason ? <p className="a3-why">{s.reason}{s.next ? ` ${s.next}` : ''}</p> : null}
            </div>
          ))}
        </div>
        <p className="a3-hint">验证用新密钥直接请求上游，不会影响正在使用旧密钥的调用。</p>
      </Sec>
      <Sec title="保存后自动测试" action={<span className="a3-t3 a3-small">测试请求不计入调用方预算</span>}>
        <label className="a3-opt"><input type="radio" className="a3-radio" name="scope" checked={scope === 'top'} onChange={() => setScope('top')} data-a3="scope-top" /><span>调用量最高的 10 个型号<small>按近 7 天调用量排序，覆盖 92% 调用 · 约 30 秒 · 预计 $0.002</small></span></label>
        <label className="a3-opt"><input type="radio" className="a3-radio" name="scope" checked={scope === 'all'} onChange={() => setScope('all')} data-a3="scope-all" /><span>全部启用型号 {provider.models} 个<small>约 3 分钟 · 预计 $0.02</small></span></label>
        <label className="a3-opt"><input type="checkbox" className="a3-cb" /><span>测试完成后通知 Owner 与 Admin</span></label>
        <p className="a3-hint" data-a3="no-rollback">不做额外回滚：未通过的线路由公开模型的路由策略（优先级与故障切换）自动避开；旧密钥请在上游后台自行处理。</p>
      </Sec>
    </Drawer>
  );
}

/** 替换后自动测试：逐条出结果、可后台运行；完成后原地切换为结果 */
export function RotationDrawer({ testId, frozen, onClose, onReplaceModelKey }: { testId: string; frozen?: boolean; onClose: () => void; onReplaceModelKey: (model: string) => void }) {
  const [test, setTest] = useState<RotationTest | null>(null);
  const timer = useRef<number>();
  useEffect(() => {
    let alive = true;
    const poll = () => a3Api.rotationTest(testId).then(t => {
      if (!alive) return;
      setTest(t);
      if (!t.finished && !frozen) timer.current = window.setTimeout(poll, 260);
    });
    poll();
    return () => { alive = false; window.clearTimeout(timer.current); };
  }, [testId, frozen]);
  if (!test) return null;
  const pct = (n: number) => `${(n / test.total) * 100}%`;
  const idline = <><span className="a3-mono">{test.oldFingerprint}</span><ArrowRight className="a3-ic-sm" /><span className="a3-mono" style={{ color: 'var(--text-primary)' }}>{test.newFingerprint}</span><span className="a3-t3 a3-small">04:31 · 林舟</span></>;
  if (!test.finished) {
    return (
      <Drawer title="密钥已替换，正在自动测试" badge={<Tag tone="acc">进行中</Tag>} idline={idline} onClose={onClose} testid="rotation-drawer"
        footer={<><span className="a3-t3 a3-small">可以关闭抽屉，测试会在后台继续，完成后在这里与通知中查看</span><span className="a3-sp" /><button type="button" className="a3-btn" onClick={onClose}>后台运行</button></>}>
        <Sec title="进度" action={<span className="a3-t2 a3-small a3-num" data-a3="run-count">{test.done} / {test.total}</span>}>
          <div className="a3-progress"><i style={{ width: pct(test.passed), background: 'var(--ok)' }} /><i style={{ width: pct(test.failed), background: 'var(--err)' }} /></div>
          <p className="a3-hint" style={{ margin: '0 0 8px' }}>{test.coverage}</p>
          {[...test.items].reverse().map(i => (
            <div className="a3-check" key={i.model}><StepIcon state={i.state} /><span className="a3-mono-main">{i.model}</span><span className={`a3-res${i.state === 'err' ? ' a3-err' : ''}`}>{i.state === 'ok' ? `${((i.ms ?? 0) / 1000).toFixed(2)} s` : `${i.status} 型号未开通`}</span></div>
          ))}
        </Sec>
      </Drawer>
    );
  }
  const fails = test.items.filter(i => i.state === 'err'), passes = test.items.filter(i => i.state === 'ok');
  return (
    <Drawer title="密钥已替换" badge={fails.length ? <Tag tone="warn">{fails.length} 个型号未通过</Tag> : <Tag tone="ok">全部通过</Tag>} idline={idline} onClose={onClose} testid="rotation-drawer"
      footer={<><button type="button" className="a3-btn is-ghost"><RotateCw className="a3-ic-sm" />测试全部启用型号</button><span className="a3-sp" /><a className="a3-btn" href="#/logs?tag=key-check"><Activity className="a3-ic-sm" />请求记录</a><button type="button" className="a3-btn" onClick={onClose}>完成</button></>}>
      <Sec>
        <div className="a3-stat" style={{ ['--cols' as string]: 4 }} data-a3="result-summary">
          <div><span>已测试</span><strong>{test.total}</strong></div><div><span>通过</span><strong className="a3-ok">{test.passed}</strong></div>
          <div><span>未通过</span><strong className="a3-err">{test.failed}</strong></div><div><span>用时 · 费用</span><strong>{Math.round(test.elapsedMs / 1000)} s · ${test.costUsd.toFixed(3)}</strong></div>
        </div>
        <div className="a3-progress"><i style={{ width: pct(test.passed), background: 'var(--ok)' }} /><i style={{ width: pct(test.failed), background: 'var(--err)' }} /></div>
        <p className="a3-hint" style={{ margin: 0 }}>测试了{test.coverage}。新密钥已生效。</p>
      </Sec>
      {fails.length ? (
        <Sec title={`未通过 · ${fails.length}`} action={<button type="button" className="a3-link is-accent">重新测试</button>}>
          {fails.map(f => (
            <div className="a3-fail" key={f.model} data-a3="fail-item">
              <div className="a3-fail-top"><Dot tone="err" /><span className="a3-mono-main">{f.model}</span><span className="a3-t3 a3-small">{f.status}</span><span className="a3-sp" />
                <button type="button" className="a3-btn is-sm" onClick={() => onReplaceModelKey(f.model)}>改用专属密钥</button><button type="button" className="a3-btn is-sm is-ghost">停用</button></div>
              <p>{f.reason}</p>
            </div>
          ))}
        </Sec>
      ) : null}
      <Sec title={`通过 · ${passes.length}`} action={<a className="a3-link is-accent" href="#/logs?tag=key-check">在请求记录中查看</a>}>
        {passes.map(p => <div className="a3-line-item" key={p.model}><Dot tone="ok" /><span className="a3-grow a3-mono-main">{p.model}</span><span className="a3-t2 a3-num">{((p.ms ?? 0) / 1000).toFixed(2)} s</span></div>)}
      </Sec>
      <Sec>
        <div className="a3-notice is-neutral" style={{ margin: 0 }} data-a3="test-traffic-note"><KeyRound className="a3-ic" /><span className="a3-grow">测试请求在请求记录里标为「密钥验证」，不计入调用方预算与限额。旧密钥 <span className="a3-mono">{test.oldFingerprint}</span> 请在上游后台自行处理。</span></div>
      </Sec>
    </Drawer>
  );
}

/** 用当前保存的密钥测一次供应方：连通、鉴权、网络 */
export function ProviderTestDrawer({ provider, onClose, onReplace }: { provider: ConsoleProvider; onClose: () => void; onReplace: () => void }) {
  const good = provider.verify.state === 'ok';
  const steps: Array<[string, 'ok' | 'err' | 'skip', string]> = good
    ? [[`连接 ${provider.host}`, 'ok', '182 ms'], ['鉴权与额度', 'ok', '账户可用'], ['读取型号列表', 'ok', `覆盖 ${provider.models} 个型号`], ['试调用', 'ok', '首字 0.8 s']]
    : [[`连接 ${provider.host}`, 'ok', '241 ms'], ['鉴权与额度', 'err', provider.keyFingerprint ? '403 密钥被拒绝或额度用尽' : '无可用密钥'], ['读取型号列表', 'skip', '已跳过'], ['试调用', 'skip', '已跳过']];
  return (
    <Drawer title={`测试 ${provider.name}`} idline={<><span className="a3-mono">{provider.keyFingerprint ?? '无可用密钥'}</span><span className="a3-t3 a3-small">用当前保存的密钥</span></>} onClose={onClose} testid="provider-test-drawer"
      footer={<><span className="a3-sp" />{good ? <button type="button" className="a3-btn"><Zap className="a3-ic-sm" />测试全部型号</button> : <button type="button" className="a3-btn" onClick={onReplace}><KeyRound className="a3-ic-sm" />替换密钥</button>}<button type="button" className="a3-btn" onClick={onClose}>完成</button></>}>
      <Sec title="连通与鉴权" action={<span className="a3-t3 a3-small">刚刚 · 1.4 s</span>}>
        {steps.map(([l, s, r]) => <div className="a3-check" key={l}><StepIcon state={s} /><span className={s === 'skip' ? 'a3-t3' : ''}>{l}</span><span className={`a3-res${s === 'err' ? ' a3-err' : ''}`}>{r}</span></div>)}
      </Sec>
      <Sec title="网络质量 · 3 次采样" action={<button type="button" className="a3-link is-accent">再测一次</button>}>
        <dl className="a3-kv"><dt>成功率</dt><dd>3 / 3</dd><dt>平均耗时</dt><dd className="a3-num">186 ms（最快 171 · 最慢 204）</dd><dt>出口线路</dt><dd>全局连接 · 部署默认</dd></dl>
      </Sec>
      <Sec title="下一步"><p className="a3-t2 a3-small" style={{ margin: 0 }}>{good ? '密钥与网络都正常。需要逐个核对型号时，用「测试全部型号」各发一次最小请求。' : '上游拒绝了当前密钥。替换一把可用的密钥，保存前会先验证，保存后自动测试调用量最高的型号。'}</p></Sec>
    </Drawer>
  );
}

/** 型号详情的「测试」分页：经公开模型或直连上游发一次真实请求 */
export function ModelTestPane({ modelId, publicName, provider }: { modelId: string; publicName: string; provider: string }) {
  const [via, setVia] = useState<'public' | 'direct'>('public');
  const [preset, setPreset] = useState('最小探测');
  const [message, setMessage] = useState('用一句话回复：你好');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ModelTestResult | null>(null);
  const [shown, setShown] = useState('');
  const [probe, setProbe] = useState(false);
  const history = useLoad<ModelTestHistoryItem[]>(() => a3Api.modelTests(modelId), [modelId]);
  const run = async () => {
    if (running) return;
    setRunning(true); setShown('');
    const r = await a3Api.testModel(modelId, { via, preset, message });
    setResult(r);
    let k = 0;
    const t = window.setInterval(() => { k += 1; setShown(r.text.slice(0, k)); if (k >= r.text.length) { window.clearInterval(t); setRunning(false); } }, 60);
  };
  return (
    <div data-a3="test-pane">
      <Sec>
        <div className="a3-form">
          <div className="a3-field is-full"><span>调用路径</span>
            <div className="a3-segwide"><button type="button" aria-pressed={via === 'public'} onClick={() => setVia('public')}>经公开模型 <span className="a3-mono">{publicName}</span></button><button type="button" aria-pressed={via === 'direct'} onClick={() => setVia('direct')}>直连上游（绕过路由）</button></div></div>
          <div className="a3-field is-full"><span>测试内容</span>
            <div className="a3-chips">{['最小探测', '流式对话', '工具调用', '图像输入', '自定义'].map(p => <button key={p} type="button" className="a3-chip" aria-pressed={p === preset} onClick={() => setPreset(p)}>{p}</button>)}</div></div>
          <label className="a3-field is-full"><span>消息</span><textarea className="a3-input" value={message} onChange={e => setMessage(e.target.value)} /></label>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
          <button type="button" className="a3-btn is-primary" data-a3="run-test" disabled={running} onClick={run}><Zap className="a3-ic-sm" />{running ? '正在测试…' : '运行测试'}</button>
          <span className="a3-t3 a3-small">预计 1 次调用 · 约 $0.0002 · 不计入调用方预算</span>
        </div>
      </Sec>
      <Sec title="最近一次结果" action={<a className="a3-link is-accent" href="#/logs">在请求记录中打开</a>}>
        {result ? (
          <>
            <div className="a3-stat" style={{ ['--cols' as string]: 4 }}>
              <div><span>结果</span><strong className="a3-ok">{result.status}</strong></div><div><span>首字</span><strong>{(result.firstTokenMs / 1000).toFixed(2)} s</strong></div>
              <div><span>总耗时</span><strong>{(result.totalMs / 1000).toFixed(2)} s</strong></div><div><span>Token · 费用</span><strong>{result.tokens} · ${result.costUsd.toFixed(4)}</strong></div>
            </div>
            <div className="a3-stream" data-a3="stream">{shown}</div>
            <p className="a3-hint">requestId <span className="a3-mono">{result.requestId}</span><span className="a3-gap" />密钥 <span className="a3-mono">{result.keyFingerprint}</span><span className="a3-gap" />路由 {via === 'public' ? `${publicName} → ${provider}` : `直连 ${provider}`}</p>
          </>
        ) : <p className="a3-t3 a3-small" style={{ margin: 0 }} data-a3="stream">还没有运行过测试。点「运行测试」发一次真实请求，回复会逐字出现。</p>}
      </Sec>
      <Sec title="测试历史" action={<span className="a3-t3 a3-small">保留 30 天</span>}>
        {(history.data ?? []).map(h => <div className="a3-line-item" key={h.at + h.trigger}><Dot tone={h.state === 'ok' ? 'ok' : 'err'} /><span className="a3-grow">{h.trigger}{h.detail ? ` · ${h.detail}` : ''}</span><span className="a3-t2 a3-num">{(h.ms / 1000).toFixed(2)} s</span><span className="a3-t3 a3-small">{h.at}</span></div>)}
      </Sec>
      <Sec title="定时健康探测" action={probe ? <Tag tone="ok">已开启</Tag> : <Tag>未开启</Tag>}>
        <p className="a3-t2 a3-small" style={{ margin: '0 0 10px' }}>开启后每 30 分钟对这个型号发一次最小请求，连续 2 次失败通知 Owner 与 Admin。会产生少量调用费用（约 $0.30 / 月）。</p>
        <button type="button" className="a3-btn is-sm" data-a3="probe-toggle" onClick={() => setProbe(v => !v)}>{probe ? '关闭定时探测' : '开启定时探测'}</button>
      </Sec>
    </div>
  );
}
