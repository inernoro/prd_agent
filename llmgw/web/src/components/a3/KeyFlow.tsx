/*
  上游密钥闭环组件（设计稿 DSN-7D11579A，验收 A-05、A-07、A-27–A-33）。

  三个抽屉，供应方、上游模型、转接上游三处共用：
  - ReplaceKeyDrawer  替换 / 重新录入 / 填写通讯密钥：粘贴后先做四步验证（只验证不保存），
                      全部通过才能「保存并开始测试」；默认测试近 7 天调用量最高的 10 个型号。
  - RotationDrawer    保存后的自动测试：逐条出结果、可后台运行，完成后原地切换为结果。
  - KeyTestDrawer     用当前保存的密钥测一次：四步结果 + 网络质量。

  密钥边界（.claude/rules/external-response-audit.md、交付说明 B2）：
  - 明文只存在这个组件的内存 state 里，只随「验证」「保存」两次请求发给服务端；
    不写地址、不写 localStorage / sessionStorage、不打日志，抽屉关闭（卸载）即丢弃；
  - 输入框是 password 类型；粘贴后界面只显示服务端回的头尾指纹 candidateFingerprint；
  - 不做额外回滚、不保留旧密钥：未通过的线路交给公开模型的路由策略（已拍板，不提供开关）。
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, AlertTriangle, ArrowRight, Check, KeyRound, Loader2, RotateCw, X, Zap } from 'lucide-react';
import type {
  KeyCheckResult, KeyCheckStep, KeyCheckStepId, KeyStatus, KeyTargetType, RotateKeyRequest, RotationTest, RotationTestItem, ScopeEstimate, TestScope,
} from '@/lib/keyLoopTypes';
import type { ApiResponse, UpstreamNetworkTestResult } from '@/lib/types';
import { checkApiKey, getRotationTest, rotateExchangeApiKeyWithTest, rotateModelApiKeyWithTest, rotatePlatformApiKeyWithTest, startRotationTest, testUpstreamNetwork } from '@/lib/api';
import { mutationOutcomeUnknown } from '@/lib/mutationOutcome';
import { Dot, Drawer, Sec, Tag, fmtMs, fmtUsd, fmtWhen } from './kit';
import './keyflow.css';

export type KeyTarget = {
  type: KeyTargetType;
  id: string;
  name: string;
  currentFingerprint: string | null;
  keyStatus: KeyStatus;
  recordedAt?: string | null;
  recordedBy?: string | null;
  /** 替换这把密钥会影响到的型号数（供应方 = 继承它的型号；型号 = 1；转接上游 = 映射的型号） */
  affectedCount: number;
  /** 供应方下用专属密钥、不受影响的型号数 */
  ownKeyCount?: number;
  host?: string | null;
};

/** 行内主操作的文案：有密钥「替换密钥」、密文解不开「重新录入」、没配置「填写密钥」（A-24） */
export function keyPrimaryLabel(status: KeyStatus): string {
  return status === 'unreadable' ? '重新录入' : status === 'missing' ? '填写密钥' : '替换密钥';
}

/** 端点审计过、确定没有写入的拒绝码；其余（含网络中断、超时、未知码）一律按「结果未知」处理 */
const ROTATE_REJECTED = ['INVALID_INPUT', 'NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_GW_AUTHORITY', 'API_KEY_CRYPTO_NOT_READY', 'KEY_CHECK_FAILED'] as const;

const STEP_LABELS: Array<[KeyCheckStepId, string]> = [['connect', '连接上游'], ['auth', '鉴权与额度'], ['models', '型号覆盖'], ['invoke', '试调用']];

type IconState = 'ok' | 'err' | 'warn' | 'skip' | 'run' | 'wait';
function StepIcon({ state }: { state: IconState }) {
  if (state === 'ok') return <span className="a3-chk-ic is-ok"><Check /></span>;
  if (state === 'err') return <span className="a3-chk-ic is-err"><X /></span>;
  if (state === 'warn') return <span className="a3-chk-ic is-warn"><AlertTriangle /></span>;
  if (state === 'run') return <span className="a3-chk-ic is-run"><Loader2 className="a3-kf-spin" /></span>;
  return <span className="a3-chk-ic is-skip" />;
}

function StepRow({ step }: { step: KeyCheckStep }) {
  const result = step.state === 'skip' ? (step.result || '已跳过') : step.result;
  // 结果短句里已经带了耗时（如「182 ms」）就不重复
  const timing = step.state !== 'skip' && step.elapsedMs != null && !/\d\s?(ms|s)(\s|$)/.test(result || '') ? ` · ${fmtMs(step.elapsedMs)}` : '';
  return (
    <div className="a3-check" data-step={step.id} data-state={step.state}>
      <StepIcon state={step.state} />
      <span className={step.state === 'skip' ? 'a3-t3' : ''}>{step.label}</span>
      <span className={`a3-res${step.state === 'err' ? ' a3-err' : step.state === 'warn' ? ' a3-warn' : step.state === 'skip' ? ' a3-t3' : ''}`}>{result}{timing}</span>
      {step.reason ? <p className={`a3-why${step.state === 'warn' ? ' is-warn' : ''}`}>{step.reason}</p> : null}
      {step.next ? <p className="a3-why is-next">下一步：{step.next}</p> : null}
    </div>
  );
}

/** 等待 / 验证中占位：服务端一次返回四步结果，进行中如实写「验证中 + 已用时」，不伪造逐步进度 */
function PendingSteps({ running }: { running: boolean }) {
  return (
    <>
      {STEP_LABELS.map(([id, label], index) => (
        <div className="a3-check" key={id} data-step={id} data-state={running ? (index === 0 ? 'running' : 'waiting') : 'idle'}>
          <StepIcon state={running && index === 0 ? 'run' : 'wait'} />
          <span className="a3-t3">{label}</span>
          <span className="a3-res a3-t3">{running ? (index === 0 ? '进行中' : '等待') : '等待粘贴'}</span>
        </div>
      ))}
    </>
  );
}

function useElapsed(active: boolean) {
  const [ms, setMs] = useState(0);
  useEffect(() => {
    if (!active) return;
    const start = Date.now();
    setMs(0);
    const timer = window.setInterval(() => setMs(Date.now() - start), 100);
    return () => window.clearInterval(timer);
  }, [active]);
  return ms;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const fmtDuration = (s: number) => (s < 60 ? `${Math.max(1, Math.round(s))} 秒` : `${Math.round(s / 60)} 分钟`);
const fmtCost = (v: number | null | undefined) => fmtUsd(v, v != null && v > 0 && v < 0.01 ? 4 : 3);

function normalizeCheck(data: unknown): KeyCheckResult | null {
  const value = data as Partial<KeyCheckResult> | null;
  if (!value || !Array.isArray(value.steps)) return null;
  return {
    checkId: value.checkId ?? '',
    passed: value.passed === true,
    elapsedMs: typeof value.elapsedMs === 'number' ? value.elapsedMs : 0,
    candidateFingerprint: value.candidateFingerprint ?? '',
    steps: value.steps,
    plan: value.plan && value.plan.top && value.plan.all ? value.plan : null,
  };
}

function CheckSummary({ check }: { check: KeyCheckResult }) {
  const ok = check.steps.filter(s => s.state === 'ok' || s.state === 'warn').length;
  return <span className={`a3-small ${check.passed ? 'a3-t3' : 'a3-err'}`} data-a3="check-sum">{ok} / {check.steps.length} 通过 · 用时 {seconds(check.elapsedMs)}</span>;
}

function Banner({ tone, children, action }: { tone?: 'err' | 'warn'; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className={`a3-kf-banner${tone ? ` is-${tone}` : ''}`} role={tone === 'err' ? 'alert' : 'status'}>
      <AlertTriangle className="a3-ic" />
      <span className="a3-grow">{children}</span>
      {action}
    </div>
  );
}

function estimateText(estimate: ScopeEstimate | null | undefined, kind: TestScope): string {
  if (!estimate) return '验证通过后给出预计耗时与费用';
  const parts: string[] = [];
  if (kind === 'top') parts.push(estimate.coveragePct != null ? `按近 7 天调用量排序，覆盖 ${Math.round(estimate.coveragePct)}% 调用` : '近 7 天没有调用数据，按启用顺序选取');
  parts.push(`约 ${fmtDuration(estimate.estSeconds)}`);
  parts.push(estimate.estCostUsd != null ? `预计 ${fmtCost(estimate.estCostUsd)}` : '有型号未定价，费用无法估算');
  return parts.join(' · ');
}

export type ReplaceKeySaveResult = ApiResponse<{ rotationTestId?: string | null }>;

function defaultSave(target: KeyTarget, body: RotateKeyRequest): Promise<ReplaceKeySaveResult> {
  if (target.type === 'platform') return rotatePlatformApiKeyWithTest(target.id, body);
  if (target.type === 'model') return rotateModelApiKeyWithTest(target.id, body);
  return rotateExchangeApiKeyWithTest(target.id, body);
}

/**
 * 替换通讯密钥：粘贴后先验证（不保存），四步全部通过才允许保存（A-27、A-28）。
 * 保存后默认测试「调用量最高的 10 个型号」（A-29）；不做额外回滚、不保留旧密钥（A-30）。
 * 提交后立即单次锁：进行中不可再点；结果未知时不允许二次提交并提示核对（A-05）。
 *
 * 可选 save：调用方接管保存请求（转接上游要先登记写会话再写）；缺省按 target.type 调对应接口。
 * 可选 onOutcomeUnknown：保存结果未知时通知调用方，便于在列表上提示核对指纹。
 */
export function ReplaceKeyDrawer({ target, onClose, onSaved, save, onOutcomeUnknown }: {
  target: KeyTarget;
  onClose: () => void;
  onSaved: (r: { rotationTestId: string | null }) => void;
  save?: (body: RotateKeyRequest) => Promise<ReplaceKeySaveResult>;
  onOutcomeUnknown?: (candidateFingerprint: string | null) => void;
}) {
  const [apiKey, setApiKey] = useState('');
  const [pasted, setPasted] = useState(false);
  const [check, setCheck] = useState<KeyCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkedValue, setCheckedValue] = useState<string | null>(null);
  const [scope, setScope] = useState<TestScope>('top');
  const [phase, setPhase] = useState<'idle' | 'saving' | 'unknown' | 'failed'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const generation = useRef(0);
  const lock = useRef(false);
  const alive = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const elapsed = useElapsed(checking);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; generation.current += 1; };
  }, []);
  useEffect(() => { if (!pasted) inputRef.current?.focus({ preventScroll: true }); }, [pasted]);

  const runCheck = useCallback(async (raw: string) => {
    const value = raw.trim();
    if (!value) return;
    const current = ++generation.current;
    setPasted(true); setChecking(true); setCheck(null); setCheckError(null); setCheckedValue(value);
    setPhase(p => (p === 'failed' ? 'idle' : p)); setSaveError(null);
    try {
      const res = await checkApiKey(target.type, target.id, { apiKey: value });
      if (current !== generation.current) return;
      if (!res.success) { setCheckError(res.error?.message || '验证请求没有成功，请稍后重新验证。'); return; }
      const normalized = normalizeCheck(res.data);
      if (normalized) setCheck(normalized);
      else setCheckError('验证服务返回的结果不完整，无法判断新密钥是否可用，请稍后重新验证。');
    } catch {
      if (current === generation.current) setCheckError('验证请求没有完成，请检查网络后重新验证。');
    } finally {
      if (current === generation.current) setChecking(false);
    }
  }, [target.type, target.id]);

  function repaste() {
    if (phase === 'saving' || phase === 'unknown') return;
    generation.current += 1;
    setApiKey(''); setPasted(false); setCheck(null); setCheckError(null); setChecking(false); setCheckedValue(null); setSaveError(null); setPhase('idle');
  }

  const plan = check?.plan ?? null;
  const noModels = plan != null && plan.all.count === 0;
  const stale = checkedValue !== null && checkedValue !== apiKey.trim();
  const canSave = !!check?.passed && !checking && !stale && apiKey.trim() !== '' && phase !== 'saving' && phase !== 'unknown';

  async function submit() {
    if (lock.current || !canSave) return;
    lock.current = true; // 单次锁：同一事件循环里的连点也只提交一次
    setPhase('saving'); setSaveError(null);
    const body: RotateKeyRequest = { apiKey: apiKey.trim(), testScope: noModels ? 'none' : scope };
    let res: ReplaceKeySaveResult | null = null;
    try { res = await (save ? save(body) : defaultSave(target, body)); } catch { res = null; }
    if (!alive.current) return;
    if (res?.success) {
      setApiKey('');
      onSaved({ rotationTestId: res.data?.rotationTestId ?? null });
      return;
    }
    if (!res || mutationOutcomeUnknown(res.error?.code, ROTATE_REJECTED)) {
      // 结果未知：可能已经生效。丢弃明文、保持锁定，只允许核对。
      setApiKey(''); setPhase('unknown');
      setSaveError(res?.error?.message ?? null);
      onOutcomeUnknown?.(check?.candidateFingerprint || null);
      return;
    }
    lock.current = false;
    setPhase('failed');
    setSaveError(res.error?.message || '保存没有成功，请稍后重试。');
  }

  const guardedClose = () => { if (phase !== 'saving') onClose(); };
  const title = target.keyStatus === 'unreadable' ? '重新录入通讯密钥' : target.keyStatus === 'missing' ? '填写通讯密钥' : '替换通讯密钥';
  const topEstimate = plan?.top;
  const allCount = plan?.all.count ?? target.affectedCount;
  const footHint = phase === 'saving' ? '正在保存，请勿关闭' : phase === 'unknown' ? '保存结果未确认，请先核对' : check?.passed && !stale ? '验证已通过，可以保存' : '四步验证全部通过后才能保存';

  return (
    <Drawer
      title={title}
      idline={<><span className="a3-t2 a3-small">{target.name}</span><span className="a3-t3 a3-small">· 影响 {target.affectedCount} 个型号{target.ownKeyCount ? `（${target.ownKeyCount} 个专属密钥型号不受影响）` : ''}</span></>}
      onClose={guardedClose}
      testid="replace-drawer"
      footer={<>
        <span className="a3-t3 a3-small">{footHint}</span><span className="a3-sp" />
        <button type="button" className="a3-btn" disabled={phase === 'saving'} onClick={guardedClose}>{phase === 'unknown' ? '关闭并核对' : '取消'}</button>
        <button type="button" className="a3-btn is-primary" data-a3="save-test" disabled={!canSave} aria-busy={phase === 'saving'} onClick={() => void submit()}>
          {phase === 'saving' ? <><Loader2 className="a3-ic-sm a3-kf-spin" />正在保存…</> : phase === 'unknown' ? '结果未确认' : noModels ? '保存密钥' : '保存并开始测试'}
        </button>
      </>}
    >
      {target.keyStatus !== 'missing' ? (
        <Sec title="当前密钥">
          {target.keyStatus === 'unreadable'
            ? <div className="a3-st"><Tag tone="err">无法解密</Tag><span className="a3-t2 a3-small">密文还在，但服务端当前无法解开，需要重新录入。</span></div>
            : <div className="a3-st"><span className="a3-fp a3-kf-fp" data-a3="fingerprint">{target.currentFingerprint ?? '—'}</span><span className="a3-t2 a3-small a3-num">{target.recordedAt ? `${fmtWhen(target.recordedAt)} 录入` : '录入时间未知'}{target.recordedBy ? ` · ${target.recordedBy}` : ''}</span></div>}
        </Sec>
      ) : null}

      <Sec title="新密钥" action={pasted ? <button type="button" className="a3-link is-accent" data-a3="repaste" disabled={phase === 'saving' || phase === 'unknown'} onClick={repaste}>重新粘贴</button> : null}>
        {pasted ? (
          <div className="a3-keybox a3-kf-keybox" data-a3="new-key-box">
            <span className={check?.candidateFingerprint ? 'a3-grow a3-kf-fp is-primary' : 'a3-grow a3-kf-placeholder'}>
              {check?.candidateFingerprint || (checking ? '正在验证…' : '已粘贴，指纹待验证返回')}
            </span>
            <span className="a3-t3 a3-small a3-kf-sans">已粘贴</span>
          </div>
        ) : (
          <input
            ref={inputRef}
            className="a3-input a3-kf-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-label="新的通讯密钥"
            data-a3="new-key-input"
            placeholder="粘贴新的通讯密钥，粘贴后自动验证"
            value={apiKey}
            onChange={e => setApiKey(e.target.value)}
            onPaste={e => { const text = e.clipboardData.getData('text'); if (!text.trim()) return; e.preventDefault(); setApiKey(text.trim()); void runCheck(text); }}
            onBlur={() => { if (apiKey.trim() && checkedValue !== apiKey.trim()) void runCheck(apiKey); }}
            onKeyDown={e => { if (e.key === 'Enter' && apiKey.trim()) { e.preventDefault(); void runCheck(apiKey); } }}
          />
        )}
        {pasted && !checking && (checkError || (check && !check.passed) || stale) && phase !== 'unknown' ? (
          <div className="a3-kf-keyrow"><button type="button" className="a3-btn is-sm" data-a3="recheck" onClick={() => void runCheck(apiKey)} disabled={!apiKey.trim()}><RotateCw className="a3-ic-sm" />重新验证</button></div>
        ) : null}
        <p className="a3-hint">密钥只发给服务端验证与加密保存；页面、日志与审计里只出现头尾指纹。关闭抽屉即从页面内存清除。</p>
      </Sec>

      <Sec title="保存前验证" action={checking ? <span className="a3-t3 a3-small a3-num" data-a3="check-sum">验证中 · {seconds(elapsed)}</span> : check ? <CheckSummary check={check} /> : <span className="a3-t3 a3-small">粘贴后自动开始</span>}>
        <div data-a3="check-list" aria-live="polite">
          {check ? check.steps.map(step => <StepRow key={step.id} step={step} />) : <PendingSteps running={checking} />}
        </div>
        {checkError ? <Banner tone="err" action={<button type="button" className="a3-link" onClick={() => void runCheck(apiKey)} disabled={!apiKey.trim()}>重新验证</button>}>{checkError}</Banner> : null}
        <p className="a3-hint">验证用新密钥直接请求上游，不会影响正在使用旧密钥的调用；验证产生的试调用在请求记录里标为「密钥验证」。</p>
      </Sec>

      <Sec title="保存后自动测试" action={<span className="a3-t3 a3-small">测试请求不计入调用方预算</span>}>
        {noModels ? <p className="a3-t2 a3-small" style={{ margin: 0 }}>这把密钥下没有启用的型号，保存后不发起测试。</p> : <>
          <label className="a3-opt">
            <input type="radio" className="a3-radio" name="key-test-scope" checked={scope === 'top'} disabled={phase === 'saving' || phase === 'unknown'} onChange={() => setScope('top')} data-a3="scope-top" />
            <span>调用量最高的 10 个型号<small>{estimateText(topEstimate, 'top')}</small>
              {topEstimate && topEstimate.count < 10 ? <small>受影响的启用型号共 {topEstimate.count} 个，将全部测试</small> : null}
              {topEstimate?.modelNames?.length ? <span className="a3-kf-models">{topEstimate.modelNames.slice(0, 10).join('、')}</span> : null}
            </span>
          </label>
          <label className="a3-opt">
            <input type="radio" className="a3-radio" name="key-test-scope" checked={scope === 'all'} disabled={phase === 'saving' || phase === 'unknown'} onChange={() => setScope('all')} data-a3="scope-all" />
            <span>全部启用型号 {allCount} 个<small>{estimateText(plan?.all, 'all')}</small></span>
          </label>
        </>}
        <p className="a3-hint" data-a3="no-rollback">不做额外回滚：未通过的线路由公开模型的路由策略（优先级与故障切换）自动避开；旧密钥请在上游后台自行处理。</p>
      </Sec>

      {phase === 'unknown' ? (
        <Sec><Banner tone="warn">保存结果未确认，新密钥可能已经生效{saveError ? `（${saveError}）` : ''}。请关闭抽屉、刷新列表，核对当前指纹是否为 {check?.candidateFingerprint ? <span className="a3-kf-fp is-primary">{check.candidateFingerprint}</span> : '新密钥的指纹'}；核对前不要重复提交。</Banner></Sec>
      ) : phase === 'failed' && saveError ? (
        <Sec><Banner tone="err">{saveError}</Banner></Sec>
      ) : null}
    </Drawer>
  );
}

const isRunning = (t: RotationTest) => t.status === 'queued' || t.status === 'running';

function itemResult(item: RotationTestItem): string {
  if (item.state === 'ok') return fmtMs(item.elapsedMs);
  if (item.state === 'err') return [item.httpStatus, item.reason || '未通过'].filter(v => v != null && v !== '').join(' ');
  return item.state === 'running' ? '测试中' : '等待';
}

/**
 * 替换后的自动测试：轮询间隔 700 ms（A-43 至少每秒刷新），逐条出结果、可「后台运行」关闭抽屉；
 * 完成后原地切换为结果（A-31、A-32），并说明测试流量的标记与预算口径（A-33）。
 * onDisableModel 失败时请抛出错误，抽屉会恢复按钮并显示原因。
 */
export function RotationDrawer({ testId, onClose, onUseOwnKey, onDisableModel, onRetest }: {
  testId: string;
  onClose: () => void;
  onUseOwnKey?: (modelId: string) => void;
  onDisableModel?: (modelId: string) => Promise<void> | void;
  onRetest?: (newTestId: string) => void;
}) {
  const [activeId, setActiveId] = useState(testId);
  const [test, setTest] = useState<RotationTest | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [disabled, setDisabled] = useState<Record<string, 'busy' | 'done'>>({});
  const [starting, setStarting] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => { setActiveId(testId); }, [testId]);
  useEffect(() => { setTest(null); setDisabled({}); setActionError(null); }, [activeId]);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let currentData: RotationTest | null = null;
    let transientFailures = 0;
    setPollError(null);
    const scheduleTransientRetry = (msg: string) => {
      if (!alive) return;
      transientFailures += 1;
      setPollError(msg);
      if ((currentData === null || isRunning(currentData)) && transientFailures <= 12) {
        const delayMs = Math.min(3000, 800 * transientFailures);
        timer = window.setTimeout(() => void poll(), delayMs);
      }
    };
    const poll = async () => {
      try {
        const res = await getRotationTest(activeId);
        if (!alive) return;
        if (!res.success) {
          const code = res.error?.code;
          if (code === 'NOT_FOUND' || code === 'UNAUTHORIZED' || code === 'FORBIDDEN') {
            setPollError(code === 'NOT_FOUND' ? '找不到这次测试记录，可能已过期或已被清理。' : res.error?.message || '无权读取这次测试进度。');
            return;
          }
          scheduleTransientRetry(res.error?.message || '读取测试进度遇到瞬时异常，正在自动重试…');
          return;
        }
        if (!res.data || !Array.isArray(res.data.items)) {
          scheduleTransientRetry('测试进度数据暂时不完整，正在自动重试…');
          return;
        }
        currentData = res.data;
        transientFailures = 0;
        setTest(res.data);
        setPollError(null);
        if (isRunning(res.data)) timer = window.setTimeout(() => void poll(), 700);
      } catch {
        scheduleTransientRetry('读取测试进度时网络瞬断，正在自动重试…');
      }
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [activeId, retry]);

  async function start(scope: 'all' | 'models', key: string, modelIds?: string[]) {
    if (!test || starting) return;
    setStarting(key); setActionError(null);
    try {
      const res = await startRotationTest({ targetType: test.targetType, targetId: test.targetId, scope, modelIds });
      if (!res.success) { setActionError(res.error?.message || '发起测试没有成功，请稍后重试。'); return; }
      if (!res.data?.rotationTestId) { setActionError('服务端没有返回新的测试编号，请稍后重试。'); return; }
      onRetest?.(res.data.rotationTestId);
      setActiveId(res.data.rotationTestId);
    } catch {
      setActionError('发起测试时网络中断，请检查后重试。');
    } finally {
      setStarting(null);
    }
  }

  async function disable(modelId: string) {
    if (!onDisableModel || disabled[modelId]) return;
    setDisabled(d => ({ ...d, [modelId]: 'busy' })); setActionError(null);
    try {
      await onDisableModel(modelId);
      setDisabled(d => ({ ...d, [modelId]: 'done' }));
    } catch (error) {
      setDisabled(d => { const next = { ...d }; delete next[modelId]; return next; });
      setActionError(error instanceof Error && error.message ? error.message : '停用没有成功，请稍后重试。');
    }
  }

  const retryButton = <button type="button" className="a3-link" onClick={() => setRetry(n => n + 1)}>重试</button>;
  if (!test) {
    return (
      <Drawer title="自动测试" onClose={onClose} testid="rotation-drawer" footer={<><span className="a3-sp" /><button type="button" className="a3-btn" onClick={onClose}>关闭</button></>}>
        <Sec>{pollError ? <Banner tone="err" action={retryButton}>{pollError}</Banner> : <p className="a3-t3 a3-small" style={{ margin: 0 }}><Loader2 className="a3-ic-sm a3-kf-spin" style={{ verticalAlign: -2, marginRight: 6 }} />正在读取测试进度…</p>}</Sec>
      </Drawer>
    );
  }

  const total = Math.max(test.total, 1);
  const pct = (n: number) => `${Math.min(100, (n / total) * 100)}%`;
  const rotation = test.trigger === 'rotation';
  const logsHref = `/logs?purpose=key-verification${test.targetType === 'platform' ? `&platformId=${encodeURIComponent(test.targetId)}` : ''}`;
  const idline = (
    <>
      {rotation && (test.oldFingerprint || test.newFingerprint) ? (
        <>
          {test.oldFingerprint ? <span className="a3-kf-fp">{test.oldFingerprint}</span> : <span className="a3-t3 a3-small">无旧密钥</span>}
          <ArrowRight className="a3-ic-sm" />
          <span className="a3-kf-fp is-primary">{test.newFingerprint ?? '—'}</span>
        </>
      ) : <span className="a3-t2 a3-small">{test.targetName}</span>}
      <span className="a3-t3 a3-small a3-num">{fmtWhen(test.startedAt)}{test.actor ? ` · ${test.actor}` : ''}</span>
    </>
  );
  const progress = <div className="a3-progress" role="progressbar" aria-valuemin={0} aria-valuemax={test.total} aria-valuenow={test.done}><i style={{ width: pct(test.passed), background: 'var(--ok)' }} /><i style={{ width: pct(test.failed), background: 'var(--err)' }} /></div>;

  if (isRunning(test)) {
    const finished = test.items.filter(i => i.state === 'ok' || i.state === 'err');
    const running = test.items.filter(i => i.state === 'running');
    return (
      <Drawer title={rotation ? '密钥已替换，正在自动测试' : '正在测试型号'} badge={<Tag tone="acc">{test.status === 'queued' ? '排队中' : '进行中'}</Tag>} idline={idline} onClose={onClose} testid="rotation-drawer"
        footer={<><span className="a3-t3 a3-small">关闭抽屉后测试在后台继续，完成后在这里查看结果</span><span className="a3-sp" /><button type="button" className="a3-btn" data-a3="run-background" onClick={onClose}>后台运行</button></>}>
        <Sec title="进度" action={<span className="a3-t2 a3-small a3-num" data-a3="run-count">{test.done} / {test.total} · 已用时 {seconds(test.elapsedMs)}</span>}>
          {progress}
          {test.coverage ? <p className="a3-hint" style={{ margin: '0 0 8px' }}>{test.coverage}</p> : null}
          {pollError ? <Banner tone="err" action={retryButton}>{pollError}（下面是最后一次读到的进度）</Banner> : null}
          <div aria-live="polite">
            {[...running, ...[...finished].reverse()].map(item => (
              <div className="a3-check" key={item.modelId} data-state={item.state}>
                <StepIcon state={item.state === 'ok' ? 'ok' : item.state === 'err' ? 'err' : 'run'} />
                <span className="a3-kf-model">{item.displayName || item.modelName}</span>
                <span className={`a3-res${item.state === 'err' ? ' a3-err' : ''}`}>{itemResult(item)}</span>
              </div>
            ))}
            {test.done === 0 && running.length === 0 ? <p className="a3-t3 a3-small" style={{ margin: 0 }}><Loader2 className="a3-ic-sm a3-kf-spin" style={{ verticalAlign: -2, marginRight: 6 }} />正在准备第一条测试请求…</p> : null}
          </div>
        </Sec>
      </Drawer>
    );
  }

  const fails = test.items.filter(i => i.state === 'err');
  const passes = test.items.filter(i => i.state === 'ok');
  const badge = test.status === 'failed' ? <Tag tone="err">任务中断</Tag> : fails.length ? <Tag tone="warn">{fails.length} 个型号未通过</Tag> : <Tag tone="ok">全部通过</Tag>;
  return (
    <Drawer title={rotation ? '密钥已替换' : '测试完成'} badge={badge} idline={idline} onClose={onClose} testid="rotation-drawer"
      footer={<>
        <button type="button" className="a3-btn is-ghost" data-a3="test-all" disabled={starting !== null} onClick={() => void start('all', 'all')}><RotateCw className="a3-ic-sm" />{starting === 'all' ? '正在发起…' : '测试全部启用型号'}</button>
        <span className="a3-sp" />
        <Link className="a3-btn" to={logsHref}><Activity className="a3-ic-sm" />请求记录</Link>
        <button type="button" className="a3-btn" onClick={onClose}>完成</button>
      </>}>
      <Sec>
        <div className="a3-stat" style={{ ['--cols' as string]: 4 }} data-a3="result-summary">
          <div><span>已测试</span><strong>{test.done}</strong></div>
          <div><span>通过</span><strong className={passes.length ? 'a3-ok' : ''}>{test.passed}</strong></div>
          <div><span>未通过</span><strong className={test.failed ? 'a3-err' : ''}>{test.failed}</strong></div>
          <div><span>用时 · 费用</span><strong>{Math.round(test.elapsedMs / 1000)} s · {fmtCost(test.costUsd)}</strong></div>
        </div>
        {progress}
        <p className="a3-hint" style={{ margin: 0 }}>{test.coverage ? `测试了${test.coverage}。` : ''}{rotation ? '新密钥已生效。' : ''}</p>
        {test.status === 'failed' ? <div style={{ marginTop: 10 }}><Banner tone="err">测试任务中途中断，只完成了 {test.done} / {test.total} 个型号，可以重新测试。</Banner></div> : null}
        {actionError ? <div style={{ marginTop: 10 }}><Banner tone="err">{actionError}</Banner></div> : null}
      </Sec>
      {fails.length ? (
        <Sec title={`未通过 · ${fails.length}`} action={<button type="button" className="a3-link is-accent" disabled={starting !== null} onClick={() => void start('models', 'failed', fails.map(f => f.modelId))}>{starting === 'failed' ? '正在发起…' : '重新测试'}</button>}>
          {fails.map(item => (
            <div className="a3-fail" key={item.modelId} data-a3="fail-item">
              <div className="a3-fail-top">
                <Dot tone="err" /><span className="a3-kf-model">{item.displayName || item.modelName}</span>
                <span className="a3-t3 a3-small a3-num">{item.httpStatus ?? '无状态码'}</span>
                <span className="a3-sp" />
                {onUseOwnKey && test.targetType === 'platform' ? <button type="button" className="a3-btn is-sm" onClick={() => onUseOwnKey(item.modelId)}><KeyRound className="a3-ic-sm" />改用专属密钥</button> : null}
                {onDisableModel ? (disabled[item.modelId] === 'done'
                  ? <span className="a3-kf-off">已停用</span>
                  : <button type="button" className="a3-btn is-sm is-ghost" disabled={disabled[item.modelId] === 'busy'} onClick={() => void disable(item.modelId)}>{disabled[item.modelId] === 'busy' ? '正在停用…' : '停用'}</button>) : null}
                <button type="button" className="a3-btn is-sm is-ghost" disabled={starting !== null} onClick={() => void start('models', item.modelId, [item.modelId])}>{starting === item.modelId ? '正在发起…' : '重新测试'}</button>
              </div>
              <p>{item.reason || '上游没有给出可读原因，详情见请求记录。'}{item.next ? ` ${item.next}` : ''}</p>
            </div>
          ))}
        </Sec>
      ) : null}
      {passes.length ? (
        <Sec title={`通过 · ${passes.length}`} action={<Link className="a3-link is-accent" to={logsHref}>在请求记录中查看</Link>}>
          {passes.map(item => <div className="a3-line-item" key={item.modelId}><Dot tone="ok" /><span className="a3-grow a3-kf-model">{item.displayName || item.modelName}</span><span className="a3-t2 a3-num">{fmtMs(item.elapsedMs)}</span></div>)}
        </Sec>
      ) : null}
      <Sec>
        <div className="a3-notice is-neutral" style={{ margin: 0 }} data-a3="test-traffic-note">
          <KeyRound className="a3-ic" />
          <span className="a3-grow">测试请求在请求记录里标为「密钥验证」，不计入调用方预算与限额。{rotation && test.oldFingerprint ? <>旧密钥 <span className="a3-kf-fp is-primary">{test.oldFingerprint}</span> 请在上游后台自行处理。</> : null}</span>
        </div>
      </Sec>
    </Drawer>
  );
}

/** 用当前保存的密钥测一次：四步结果（失败时主操作「替换密钥」）+ 网络质量（只建连接，不发推理） */
export function KeyTestDrawer({ target, onClose, onReplace, onStartFullTest }: {
  target: KeyTarget;
  onClose: () => void;
  onReplace: () => void;
  onStartFullTest?: (testId: string) => void;
}) {
  const stored = target.keyStatus === 'ok';
  const canNetwork = target.type !== 'model';
  const [check, setCheck] = useState<KeyCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [network, setNetwork] = useState<UpstreamNetworkTestResult | null>(null);
  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const checkGen = useRef(0);
  const netGen = useRef(0);
  const checkElapsed = useElapsed(checking);
  const netElapsed = useElapsed(networkBusy);

  const runCheck = useCallback(async () => {
    const current = ++checkGen.current;
    setChecking(true); setCheck(null); setCheckError(null);
    try {
      const res = await checkApiKey(target.type, target.id, { useStoredKey: true });
      if (current !== checkGen.current) return;
      if (!res.success) { setCheckError(res.error?.message || '测试请求没有成功，请稍后再测。'); return; }
      const normalized = normalizeCheck(res.data);
      if (normalized) { setCheck(normalized); setCheckedAt(new Date().toISOString()); }
      else setCheckError('测试服务返回的结果不完整，请稍后再测。');
    } catch {
      if (current === checkGen.current) setCheckError('测试请求没有完成，请检查网络后再测。');
    } finally {
      if (current === checkGen.current) setChecking(false);
    }
  }, [target.type, target.id]);

  const runNetwork = useCallback(async () => {
    if (target.type === 'model') return;
    const current = ++netGen.current;
    setNetworkBusy(true); setNetwork(null); setNetworkError(null);
    try {
      const res = await testUpstreamNetwork(target.type, target.id);
      if (current !== netGen.current) return;
      if (res.success && res.data) setNetwork(res.data);
      else setNetworkError((!res.success && res.error?.message) || '网络测试没有成功，请稍后再测。');
    } catch {
      if (current === netGen.current) setNetworkError('网络测试没有完成，请检查连接后再测。');
    } finally {
      if (current === netGen.current) setNetworkBusy(false);
    }
  }, [target.type, target.id]);

  useEffect(() => {
    if (stored) void runCheck();
    if (canNetwork) void runNetwork();
    return () => { checkGen.current += 1; netGen.current += 1; };
  }, [stored, canNetwork, runCheck, runNetwork]);

  async function startFull() {
    if (starting || !onStartFullTest) return;
    setStarting(true); setStartError(null);
    try {
      const res = await startRotationTest({ targetType: target.type, targetId: target.id, scope: 'all' });
      if (res.success && res.data?.rotationTestId) onStartFullTest(res.data.rotationTestId);
      else setStartError((!res.success && res.error?.message) || '发起测试没有成功，请稍后重试。');
    } catch {
      setStartError('发起测试时网络中断，请检查后重试。');
    } finally {
      setStarting(false);
    }
  }

  const failed = !stored || (!!check && !check.passed);
  const good = stored && !!check?.passed;
  const replaceLabel = keyPrimaryLabel(target.keyStatus);
  const next = !stored
    ? target.keyStatus === 'unreadable' ? '保存的密文无法解开，重新录入一把可用的密钥；保存前会先验证。' : '还没有保存通讯密钥，填写后会先验证，再自动测试调用量最高的型号。'
    : checking ? '正在用当前保存的密钥请求上游…'
      : good ? '密钥与连接正常。需要逐个核对型号时，用「测试全部启用型号」各发一次最小请求。'
        : check ? '上游没有通过当前密钥。替换一把可用的密钥，保存前会先验证，保存后自动测试调用量最高的型号。'
          : checkError ? '这次没有拿到测试结果，可以再测一次。' : '';

  return (
    <Drawer title={`测试 ${target.name}`}
      idline={<>{target.currentFingerprint ? <span className="a3-kf-fp is-primary">{target.currentFingerprint}</span> : <span className="a3-t3 a3-small">{target.keyStatus === 'unreadable' ? '密文无法解密' : '无可用密钥'}</span>}<span className="a3-t3 a3-small">用当前保存的密钥</span></>}
      onClose={onClose} testid="key-test-drawer"
      footer={<>
        <span className="a3-sp" />
        {failed ? <button type="button" className="a3-btn is-primary" data-a3="test-replace" onClick={onReplace}><KeyRound className="a3-ic-sm" />{replaceLabel}</button> : null}
        {good && onStartFullTest ? <button type="button" className="a3-btn" data-a3="test-all" disabled={starting} onClick={() => void startFull()}><Zap className="a3-ic-sm" />{starting ? '正在发起…' : '测试全部启用型号'}</button> : null}
        <button type="button" className="a3-btn" onClick={onClose}>完成</button>
      </>}>
      <Sec title="连通与鉴权" action={stored ? (checking ? <span className="a3-t3 a3-small a3-num">验证中 · {seconds(checkElapsed)}</span> : <span className="a3-st">{check ? <span className="a3-t3 a3-small a3-num">{fmtWhen(checkedAt)} · {seconds(check.elapsedMs)}</span> : null}<button type="button" className="a3-link is-accent" onClick={() => void runCheck()}>再测一次</button></span>) : null}>
        {!stored ? (
          <Banner tone={target.keyStatus === 'unreadable' ? 'err' : 'warn'}>{target.keyStatus === 'unreadable' ? '保存的密文当前无法解密，测不了鉴权。' : '还没有保存通讯密钥，测不了鉴权。'}</Banner>
        ) : (
          <div data-a3="check-list" aria-live="polite">
            {check ? check.steps.map(step => <StepRow key={step.id} step={step} />) : <PendingSteps running={checking} />}
          </div>
        )}
        {checkError ? <Banner tone="err" action={<button type="button" className="a3-link" onClick={() => void runCheck()}>再测一次</button>}>{checkError}</Banner> : null}
      </Sec>
      {canNetwork ? (
        <Sec title="网络质量 · 3 次采样" action={networkBusy ? <span className="a3-t3 a3-small a3-num">测试中 · {seconds(netElapsed)}</span> : <button type="button" className="a3-link is-accent" onClick={() => void runNetwork()}>再测一次</button>}>
          {network ? (
            <dl className="a3-kv">
              <dt>成功率</dt><dd className={`a3-num${network.successCount < network.sampleCount ? ' a3-err' : ''}`}>{network.successCount} / {network.sampleCount}</dd>
              <dt>平均耗时</dt><dd className="a3-num">{network.averageMs != null ? `${network.averageMs} ms（最快 ${network.minMs ?? '—'} · 最慢 ${network.maxMs ?? '—'}）` : '—'}</dd>
              <dt>出口线路</dt><dd>{network.route || '—'}</dd>
            </dl>
          ) : networkBusy ? <p className="a3-t3 a3-small" style={{ margin: 0 }}><Loader2 className="a3-ic-sm a3-kf-spin" style={{ verticalAlign: -2, marginRight: 6 }} />按已保存的连接配置建立 3 次连接，每次最多 5 秒…</p> : null}
          {networkError ? <Banner tone="err">{networkError}</Banner> : null}
          <p className="a3-hint">只建立连接，不发起模型推理；结果仅代表本次短时采样。</p>
        </Sec>
      ) : null}
      {next || startError ? (
        <Sec title="下一步">
          {next ? <p className="a3-t2 a3-small" style={{ margin: 0 }}>{next}</p> : null}
          {startError ? <div style={{ marginTop: 8 }}><Banner tone="err">{startError}</Banner></div> : null}
        </Sec>
      ) : null}
    </Drawer>
  );
}
