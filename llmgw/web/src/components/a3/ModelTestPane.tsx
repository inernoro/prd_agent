/*
  型号详情的「测试」分页（F11，A-34–A-36）：经公开模型或直连上游发一次真实请求。
  - 回复逐字出现（SSE start → delta → done / error），运行中按钮锁住并显示「正在测试…」；
  - 发出后到首字之前显示已等待秒数，不让人对着静止的「加载中」干等；
  - 结果只显示密钥尾号，完整密钥不进浏览器；失败写人话原因，上游原始返回只进请求记录；
  - 定时健康探测默认关闭，开启前用确认弹窗说明频率、通知对象与预计费用。
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Zap } from 'lucide-react';
import { getModelTests, runModelTest, setModelProbe } from '@/lib/api';
import { buildLogRequestHref } from '@/lib/logNavigation';
import type { ModelTestFrame, ModelTestPreset, ModelTestResult, ModelTestsData, ModelTestVia } from '@/lib/keyLoopTypes';
import { useDialogs } from '@/components/ConfirmDialog';
import { Dot, Sec, Tag, fingerprintTail, fmtMs, fmtUsd, fmtWhen } from './kit';

const PRESETS: Array<{ key: ModelTestPreset; label: string; message: string }> = [
  { key: 'minimal', label: '最小探测', message: '用一句话回复：你好' },
  { key: 'stream', label: '流式对话', message: '请分三句话介绍你自己。' },
  { key: 'tools', label: '工具调用', message: '查询北京今天的天气。' },
  { key: 'vision', label: '图像输入', message: '描述这张图片里有什么。' },
  { key: 'custom', label: '自定义', message: '' },
];

const TRIGGER_LABELS: Record<string, string> = {
  manual: '手动测试',
  rotation: '换密钥后自动测试',
  probe: '定时探测',
  check: '保存前验证',
};

type RunState = {
  phase: 'idle' | 'running' | 'done' | 'error';
  requestId: string | null;
  route: string | null;
  keyFingerprint: string | null;
  text: string;
  result: ModelTestResult | null;
  error: string | null;
};

const IDLE: RunState = { phase: 'idle', requestId: null, route: null, keyFingerprint: null, text: '', result: null, error: null };

export function ModelTestPane({ modelId, publicId, providerName, canRun }: { modelId: string; publicId: string | null; providerName: string; canRun: boolean }) {
  const { confirm } = useDialogs();
  const [via, setVia] = useState<ModelTestVia>(publicId ? 'public' : 'direct');
  const [preset, setPreset] = useState<ModelTestPreset>('minimal');
  const [message, setMessage] = useState(PRESETS[0].message);
  const [run, setRun] = useState<RunState>(IDLE);
  const [elapsed, setElapsed] = useState(0);
  const [tests, setTests] = useState<ModelTestsData | null>(null);
  const [testsError, setTestsError] = useState<string | null>(null);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const loadTests = useCallback(async () => {
    setTestsError(null);
    try {
      const res = await getModelTests(modelId);
      if (res.success) setTests(res.data);
      else setTestsError(res.error?.message || '测试记录读取失败');
    } catch {
      setTestsError('测试记录读取中断，请稍后重试');
    }
  }, [modelId]);

  useEffect(() => { void loadTests(); }, [loadTests]);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => { if (!publicId && via === 'public') setVia('direct'); }, [publicId, via]);

  // 发出后每秒刷新已等待时间：首字前不出现静止的「加载中」
  useEffect(() => {
    if (run.phase !== 'running') return;
    const started = Date.now();
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [run.phase]);

  function choosePreset(next: ModelTestPreset) {
    const prev = PRESETS.find((p) => p.key === preset);
    const target = PRESETS.find((p) => p.key === next);
    if (target && (message.trim() === '' || message === prev?.message) && target.message) setMessage(target.message);
    setPreset(next);
  }

  async function start() {
    if (runningRef.current || !canRun) return;
    runningRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    setRun({ ...IDLE, phase: 'running' });
    const onFrame = (frame: ModelTestFrame) => {
      setRun((cur) => {
        if (frame.type === 'start') return { ...cur, requestId: frame.requestId, route: frame.route, keyFingerprint: frame.keyFingerprint };
        if (frame.type === 'delta') return { ...cur, text: cur.text + frame.text };
        if (frame.type === 'done') {
          const r = frame.result;
          return { ...cur, phase: r.state === 'ok' ? 'done' : 'error', result: r, text: cur.text || r.text, requestId: r.requestId || cur.requestId, route: r.route || cur.route, keyFingerprint: r.keyFingerprint ?? cur.keyFingerprint, error: r.state === 'ok' ? null : r.reason || '这次测试没有成功' };
        }
        return { ...cur, phase: 'error', error: frame.message || '这次测试没有成功', result: frame.result ?? cur.result };
      });
    };
    try {
      await runModelTest(modelId, { via, preset, message }, onFrame, controller.signal);
    } catch {
      if (!controller.signal.aborted) onFrame({ type: 'error', code: 'STREAM_INTERRUPTED', message: '测试连接中断，结果可能不完整，请到请求记录核对' });
    } finally {
      runningRef.current = false;
      abortRef.current = null;
      // 流结束但没收到 done / error：如实说中断，而不是一直转圈
      setRun((cur) => (cur.phase === 'running' ? { ...cur, phase: 'error', error: '测试连接已结束但没有收到结果，请到请求记录核对' } : cur));
      void loadTests();
    }
  }

  async function toggleProbe(enable: boolean) {
    if (probeBusy || !tests) return;
    const probe = tests.probe;
    if (enable) {
      const ok = await confirm({
        title: '开启定时健康探测？',
        description: `每 ${probe.intervalMinutes || 30} 分钟发一次最小请求；连续 ${probe.notifyAfterFailures || 2} 次失败通知 ${probe.notify || 'Owner 与 Admin'}；预计费用 ${probe.estMonthlyCostUsd == null ? '未知（型号未定价）' : `约 ${fmtUsd(probe.estMonthlyCostUsd, 2)} / 月`}。探测请求不计入调用方预算。`,
        confirmLabel: '开启探测',
      });
      if (!ok) return;
    }
    setProbeBusy(true);
    setProbeError(null);
    try {
      const res = await setModelProbe(modelId, enable);
      if (res.success) setTests((cur) => (cur ? { ...cur, probe: res.data } : cur));
      else setProbeError(res.error?.message || '探测设置保存失败');
    } catch {
      setProbeError('探测设置保存结果未确认，请刷新后核对');
    } finally {
      setProbeBusy(false);
    }
  }

  const estimate = tests?.estimates?.[preset];
  const result = run.result;
  const running = run.phase === 'running';
  const tokens = result && (result.inputTokens != null || result.outputTokens != null) ? (result.inputTokens ?? 0) + (result.outputTokens ?? 0) : null;
  const probe = tests?.probe;
  const latestHistory = tests?.items?.[0] ?? null;
  const activeRequestId = run.requestId ?? latestHistory?.requestId ?? null;

  return (
    <div data-a3="test-pane">
      <Sec>
        <div className="a3-form">
          <div className="a3-field is-full">
            <span>调用路径</span>
            <div className="a3-segwide" role="group" aria-label="调用路径">
              <button
                type="button"
                aria-pressed={via === 'public'}
                disabled={!publicId}
                title={publicId ? `经公开模型 ${publicId}` : '还没有公开模型引用这个型号'}
                onClick={() => setVia('public')}
              >
                <span className="a3-segwide-lbl">经公开模型</span>
                <span className="a3-mono a3-segwide-id">{publicId ?? '—'}</span>
              </button>
              <button type="button" aria-pressed={via === 'direct'} title="直连上游（绕过路由）" onClick={() => setVia('direct')}>
                直连上游（绕过路由）
              </button>
            </div>
          </div>
          <div className="a3-field is-full">
            <span>测试内容</span>
            <div className="a3-chips">
              {PRESETS.map((p) => <button key={p.key} type="button" className="a3-chip" aria-pressed={p.key === preset} onClick={() => choosePreset(p.key)}>{p.label}</button>)}
            </div>
          </div>
          <label className="a3-field is-full">
            <span>消息</span>
            <textarea className="a3-input" value={message} onChange={(e) => setMessage(e.target.value)} maxLength={4000} />
          </label>
        </div>
        <div className="a3-test-run">
          {canRun ? (
            <button type="button" className="a3-btn is-primary" data-a3="run-test" disabled={running || !message.trim()} onClick={() => void start()}>
              <Zap className="a3-ic-sm" />{running ? '正在测试…' : '运行测试'}
            </button>
          ) : <span className="a3-t2 a3-small">当前角色只能查看测试记录，运行测试需要配置写权限。</span>}
          <span className="a3-t3 a3-small">
            {estimate ? `预计 ${estimate.calls} 次调用 · ${estimate.costUsd == null ? '费用未知（未定价）' : `约 ${fmtUsd(estimate.costUsd)}`} · 不计入调用方预算` : testsError ? '预计费用暂时读不到' : '正在读取预计费用…'}
          </span>
        </div>
      </Sec>

      <Sec title="最近一次结果" action={activeRequestId ? <Link className="a3-link is-accent" to={buildLogRequestHref(activeRequestId)}>在请求记录中打开</Link> : null}>
        {run.phase === 'idle' ? (
          latestHistory ? (
            <>
              <div className="a3-stat" data-a3="latest-history-summary">
                <div>
                  <span>结果</span>
                  <strong className={latestHistory.state === 'ok' ? 'a3-ok' : 'a3-err'}>
                    {latestHistory.httpStatus ?? (latestHistory.state === 'ok' ? '通过' : '失败')}
                  </strong>
                </div>
                <div>
                  <span>总耗时</span>
                  <strong>{fmtMs(latestHistory.totalMs)}</strong>
                </div>
                <div>
                  <span>测试时间</span>
                  <strong>{fmtWhen(latestHistory.at)}</strong>
                </div>
              </div>
              <p className="a3-hint a3-flush" data-a3="stream">
                {TRIGGER_LABELS[latestHistory.trigger] ?? latestHistory.trigger}
                {latestHistory.via ? ` · ${latestHistory.via === 'public' ? `经公开模型${publicId ? ` ${publicId}` : ''}` : `直连 ${providerName}`}` : ''}
                {latestHistory.detail ? ` · ${latestHistory.detail}` : ''}
                {latestHistory.requestId ? <><span className="a3-gap" />requestId <span className="a3-mono">{latestHistory.requestId}</span></> : null}
              </p>
            </>
          ) : !tests && !testsError ? (
            <p className="a3-t3 a3-small a3-flush" data-a3="stream">正在读取最近测试记录…</p>
          ) : (
            <p className="a3-t3 a3-small a3-flush" data-a3="stream">还没有运行过测试。点「运行测试」发一次真实请求，回复会逐字出现。</p>
          )
        ) : (
          <>
            {result ? (
              <div className="a3-stat a3-stat-4">
                <div><span>结果</span><strong className={result.state === 'ok' ? undefined : 'a3-err'}>{result.httpStatus ?? (result.state === 'ok' ? '成功' : '失败')}</strong></div>
                <div><span>首字</span><strong>{fmtMs(result.firstTokenMs)}</strong></div>
                <div><span>总耗时</span><strong>{fmtMs(result.totalMs)}</strong></div>
                <div><span>Token · 费用</span><strong>{tokens == null ? '—' : tokens} · {fmtUsd(result.costUsd)}</strong></div>
              </div>
            ) : null}
            <div className="a3-stream" data-a3="stream" aria-live="polite">
              {run.text || (running ? <span className="a3-t3">已发出请求，等待首字 · {elapsed} 秒</span> : null)}
            </div>
            {run.error ? <p className="a3-test-why">{run.error}</p> : null}
            {run.requestId || run.keyFingerprint || run.route ? (
              <p className="a3-hint">
                requestId <span className="a3-mono">{run.requestId ?? '—'}</span>
                <span className="a3-gap" />密钥 <span className="a3-mono">{fingerprintTail(run.keyFingerprint)}</span>
                <span className="a3-gap" />路由 {run.route ?? (via === 'public' ? `${publicId ?? ''} → ${providerName}` : `直连 ${providerName}`)}
              </p>
            ) : null}
          </>
        )}
      </Sec>

      <Sec title="测试历史" action={<span className="a3-t3 a3-small">保留 {tests?.retentionDays ?? 30} 天</span>}>
        {testsError ? (
          <p className="a3-t2 a3-small a3-flush">测试记录读取失败：{testsError}<button type="button" className="a3-inline-act" onClick={() => void loadTests()}>重试</button></p>
        ) : !tests ? (
          <p className="a3-t3 a3-small a3-flush">正在读取测试记录…</p>
        ) : tests.items.length === 0 ? (
          <p className="a3-t3 a3-small a3-flush">最近 {tests.retentionDays} 天没有测试记录。</p>
        ) : tests.items.map((h) => (
          <div className="a3-line-item" key={h.id}>
            <Dot tone={h.state === 'ok' ? 'ok' : 'err'} />
            <span className="a3-grow">
              {TRIGGER_LABELS[h.trigger] ?? h.trigger}
              {h.httpStatus != null ? ` · ${h.httpStatus}` : ''}
              {h.detail ? ` · ${h.detail}` : ''}
            </span>
            <span className="a3-t2 a3-num">{fmtMs(h.totalMs)}</span>
            <span className="a3-t3 a3-small">{fmtWhen(h.at)}</span>
          </div>
        ))}
      </Sec>

      <Sec title="定时健康探测" action={probe?.enabled ? <Tag tone="ok">已开启</Tag> : <Tag>未开启</Tag>}>
        <p className="a3-t2 a3-small a3-test-probe">
          {probe
            ? `开启后每 ${probe.intervalMinutes || 30} 分钟对这个型号发一次最小请求，连续 ${probe.notifyAfterFailures || 2} 次失败通知 ${probe.notify || 'Owner 与 Admin'}。会产生少量调用费用（${probe.estMonthlyCostUsd == null ? '型号未定价，费用未知' : `约 ${fmtUsd(probe.estMonthlyCostUsd, 2)} / 月`}）。`
            : '默认关闭。开启前会说明探测频率、通知对象与预计费用。'}
          {probe?.lastRunAt ? ` 最近一次 ${fmtWhen(probe.lastRunAt)}${probe.lastState === 'err' ? '，失败' : '，通过'}。` : ''}
        </p>
        {probeError ? <p className="a3-test-why">{probeError}</p> : null}
        {canRun && probe ? (
          <button type="button" className="a3-btn is-sm" data-a3="probe-toggle" disabled={probeBusy} onClick={() => void toggleProbe(!probe.enabled)}>
            {probeBusy ? '正在保存…' : probe.enabled ? '关闭定时探测' : '开启定时探测'}
          </button>
        ) : null}
      </Sec>
    </div>
  );
}
