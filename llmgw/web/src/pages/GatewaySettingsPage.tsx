// 服务网关设置：网关自己要调模型时，用哪个模型。
//
// 控制台内部功能（单价探测、意图推导、异常归因等）调用模型时，由服务端自管凭据并失效自愈，
// 本页只让用户决定模型策略，并提供当场连通测试、只读身份核对与失败恢复入口。
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { PlugZap } from 'lucide-react';
import { getSystemSettings, saveSystemSettings, testSystemSettings } from '@/lib/api';
import type { SystemGatewaySettings, SystemGatewayTestResult } from '@/lib/types';
import { useAuth } from '@/lib/auth';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { PageHead } from '@/components/a3/kit';
import { CardsSkeleton, InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import { HelpPopover } from '@/components/PageShell';
import { Spinner } from '@/components/ui';
import './GatewaySettingsPage.css';

type ModelSource = 'auto' | 'pool' | 'model';

const SOURCES: Array<{ id: ModelSource; label: string; hint: string }> = [
  { id: 'auto', label: '沿用网关默认对话模型', hint: '自动跟随公开模型中对话用途默认项' },
  { id: 'model', label: '指定固定公开模型', hint: '锁定单一公开标识，线路按配置调度' },
];

const CREDENTIAL_TEXT: Record<SystemGatewaySettings['credentialState'], string> = {
  ready: '服务端已签发',
  'will-issue': '还没签过，首次调用时自动签发',
  'will-reissue': '旧的已失效，下次调用自动重签',
};

function testingStage(seconds: number): string {
  if (seconds < 5) return '正在确认系统密钥，然后真发一次极短对话。';
  if (seconds < 15) return '请求已发出，正在等模型回第一个字，一般十几秒内出结果。';
  if (seconds < 40) return '比平时慢：单轮最长等 40 秒，超时会如实报失败。';
  return '首轮疑似凭据问题，正在自动重签密钥再试一次。';
}

export function GatewaySettingsPage() {
  let tenantId: string | undefined;
  try {
    tenantId = useAuth().tenant?.id;
  } catch {
    tenantId = undefined;
  }
  const cacheKey = `gateway-settings:${tenantId ?? 'default'}`;

  const [initialCache] = useState<SystemGatewaySettings | null>(
    () => readViewCache<SystemGatewaySettings>(cacheKey)?.value ?? null,
  );
  const [data, setData] = useState<SystemGatewaySettings | null>(initialCache);
  const [source, setSource] = useState<ModelSource>(() => initialCache?.modelSource ?? 'auto');
  const [poolId, setPoolId] = useState<string>(
    () => initialCache?.modelGroupId ?? initialCache?.pools.find((p) => p.isDefault)?.id ?? '',
  );
  const [modelName, setModelName] = useState<string>(() => initialCache?.modelName ?? '');
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveUncertain, setSaveUncertain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const testSeq = useRef(0);
  const [testElapsed, setTestElapsed] = useState(0);
  const [testResult, setTestResult] = useState<SystemGatewayTestResult | null>(null);
  const testTimer = useRef<number | null>(null);
  const [modelQuery, setModelQuery] = useState('');
  const lastQueryRef = useRef('');
  const loadSeq = useRef(0);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!testing) {
      if (testTimer.current !== null) {
        window.clearInterval(testTimer.current);
        testTimer.current = null;
      }
      return;
    }
    const startedAt = Date.now();
    setTestElapsed(0);
    testTimer.current = window.setInterval(() => {
      setTestElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => {
      if (testTimer.current !== null) {
        window.clearInterval(testTimer.current);
        testTimer.current = null;
      }
    };
  }, [testing]);

  const load = async (applySelection = true, query = modelQuery, reconcile = false) => {
    const loadId = ++loadSeq.current;
    setReading(true);
    const res = await getSystemSettings(query).catch(() => ({
      success: false as const,
      data: null,
      error: { code: 'NETWORK_ERROR', message: '配置读取失败' },
    }));
    if (loadSeq.current !== loadId) return;
    setReading(false);
    if (!res.success) {
      setError(res.error?.message || '加载失败');
      return;
    }
    setData(res.data);
    if (!query.trim()) writeViewCache(cacheKey, res.data);
    if (reconcile) {
      setSaveUncertain(false);
      setError(null);
    }
    if (!applySelection) return;
    setSource(res.data.modelSource);
    setPoolId(res.data.modelGroupId ?? res.data.pools.find((p) => p.isDefault)?.id ?? '');
    setModelName(res.data.modelName ?? '');
  };

  useEffect(() => {
    void load(true, '', false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey]);

  useEffect(() => {
    if (lastQueryRef.current === modelQuery) return;
    lastQueryRef.current = modelQuery;
    if (!data) return;
    const timer = window.setTimeout(() => { void load(false, modelQuery); }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelQuery]);

  const invalidateTestResult = () => {
    testSeq.current += 1;
    setTestResult(null);
    setTesting(false);
  };

  const selectionSeq = useRef(0);
  const changeSelection = (apply: () => void) => {
    selectionSeq.current += 1;
    apply();
    invalidateTestResult();
  };

  const save = async () => {
    if (saveUncertain || saving) return;
    const selectionAtStart = selectionSeq.current;
    setSaving(true);
    setError(null);
    setNotice(null);
    let res: Awaited<ReturnType<typeof saveSystemSettings>>;
    try {
      res = await saveSystemSettings({
        modelSource: source,
        modelGroupId: source === 'pool' ? poolId : undefined,
        modelName: source === 'model' ? modelName : undefined,
      });
    } catch {
      res = { success: false, data: null, error: { code: 'NETWORK_ERROR', message: '保存响应读取中断' } };
    } finally {
      setSaving(false);
    }
    if (!res.success) {
      if (!['INVALID_INPUT', 'INVALID_MODEL_SOURCE', 'MODEL_POOL_REQUIRED', 'MODEL_POOL_NOT_FOUND', 'MODEL_POOL_NOT_MIGRATED', 'MODEL_NAME_REQUIRED', 'MODEL_NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED'].includes(res.error.code)) {
        ++loadSeq.current;
        invalidateTestResult();
        setSaveUncertain(true);
        setError('保存结果未确认，当前选择已保留。请重新读取配置核对，再保存或测试。');
      } else {
        setError(res.error.message || '保存被拒绝');
      }
      return;
    }
    invalidateTestResult();
    const editedDuringSave = selectionSeq.current !== selectionAtStart;
    setNotice(editedDuringSave
      ? '已保存提交时的选择；当前修改尚未保存。连接测试结论已清除。'
      : '已保存，后续系统调用将使用此配置。原连接测试结论已清除。');
    await load(!editedDuringSave, modelQuery, true);
  };

  const runTest = async () => {
    if (saveUncertain || testing) return;
    const runId = ++testSeq.current;
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const res = await testSystemSettings();
      if (testSeq.current !== runId) return;
      if (!res.success) {
        setError(res.error?.message || '测试请求失败');
        return;
      }
      setTestResult(res.data);
    } finally {
      if (testSeq.current === runId) setTesting(false);
    }
  };

  if (!data) {
    return (
      <div className="a3-page lg-gateway-settings" data-a3="gateway-settings-page" data-ready="true">
        <PageHead
          title="服务网关设置"
          meta={<span>选择网关内部功能使用的模型策略</span>}
          actions={<Link className="a3-btn is-ghost" to="/settings">提醒与费用校准</Link>}
        />
        {error ? (
          <div className="a3-notice is-err" role="alert">
            <span className="a3-grow">{error}</span>
            <button type="button" className="a3-btn is-sm" onClick={() => void load(true, modelQuery, true)}>
              重新读取配置
            </button>
          </div>
        ) : (
          <CardsSkeleton count={2} a3 label="正在读取系统级配置" />
        )}
      </div>
    );
  }

  const modelOptions = modelName && !data.models.some((m) => m.publicId === modelName)
    ? [{ id: `current:${modelName}`, publicId: modelName, name: `${modelName}（当前选择）` }, ...data.models]
    : data.models;

  const sourceOptions = data.modelSource === 'pool' || source === 'pool'
    ? [...SOURCES, { id: 'pool' as const, label: '现有模型池（兼容配置）', hint: '保留旧设置，新配置请改用公开模型' }]
    : SOURCES;

  const dirty = source !== data.modelSource
    || (source === 'pool' && poolId !== (data.modelGroupId ?? ''))
    || (source === 'model' && modelName !== (data.modelName ?? ''));

  const effectiveLabel = data.modelSource === 'model'
    ? (data.modelName || '未指定公开模型')
    : data.modelSource === 'pool'
      ? (data.pools.find((p) => p.id === data.modelGroupId)?.name || data.modelGroupId || '现有模型池')
      : '沿用网关默认对话模型';

  const statusTagClass = saveUncertain ? 'a3-tag is-err' : dirty ? 'a3-tag is-warn' : 'a3-tag is-ok';
  const statusTagText = saveUncertain ? '保存结果未确认' : dirty ? '有未保存修改' : '与已保存配置一致';

  return (
    <div className="a3-page lg-gateway-settings" data-a3="gateway-settings-page" data-ready="true">
      <PageHead
        title="服务网关设置"
        meta={(
          <>
            <span><span className={statusTagClass} role="status">{statusTagText}</span></span>
            <span>当前生效：<b>{effectiveLabel}</b></span>
            {reading ? <InlineRefreshBadge label="正在同步系统级配置" /> : null}
          </>
        )}
        actions={(
          <>
            <HelpPopover label="系统功能与调用用途" align="end">
              <div className="gws-help-list">
                <p>网关内部诊断、单价采集与意图推导统一复用此处选定的模型策略，无需手动填写接口地址或密钥。</p>
                <p>系统密钥由服务端自动签发并在失效时自愈重签，明文不会下发到浏览器。</p>
                <p>测试模型调用只针对已保存配置发起一次真实短对话，耗时与实际执行模型会直接回显；改选后需先保存再测试。</p>
              </div>
            </HelpPopover>
            <Link className="a3-btn is-ghost" to="/settings">提醒与费用校准</Link>
            <button
              type="button"
              className="a3-btn"
              disabled={saveUncertain || testing || dirty}
              onClick={() => void runTest()}
            >
              {testing ? <Spinner size={14} /> : <PlugZap size={14} aria-hidden="true" />}
              {testing ? `正在测试 ${testElapsed}s` : '测试模型调用'}
            </button>
            <button
              type="button"
              className="a3-btn is-primary"
              disabled={saveUncertain || saving || !dirty}
              onClick={() => void save()}
            >
              {saving ? '正在保存…' : '保存设置'}
            </button>
          </>
        )}
      />

      {error ? (
        <div className="a3-notice is-err" role="alert">
          <span className="a3-grow">{error}</span>
          <button
            type="button"
            className="a3-btn is-sm"
            disabled={saving || testing}
            onClick={() => void load(false, modelQuery, true)}
          >
            重新读取配置
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="a3-notice is-ok" role="status">
          <span className="a3-grow">{notice}</span>
        </div>
      ) : null}

      <div className="gws-grid">
        <section className="gws-main" aria-label="系统级模型策略">
          <div className="gws-sec-head">
            <h2>系统级模型策略</h2>
          </div>
          <p className="gws-sec-sub">网关内部智能诊断、单价探测与意图推导统一走此配置。</p>

          <div className="gws-mode-cards" role="radiogroup" aria-label="系统级模型来源">
            {sourceOptions.map((item) => (
              <label key={item.id} className={`gws-mode-card${source === item.id ? ' is-active' : ''}`}>
                <input
                  type="radio"
                  name="system-model-source"
                  value={item.id}
                  checked={source === item.id}
                  disabled={saveUncertain}
                  onChange={() => changeSelection(() => setSource(item.id))}
                />
                <span className="gws-mode-text">
                  <strong>{item.label}</strong>
                  <small>{item.hint}</small>
                </span>
              </label>
            ))}
          </div>

          {source === 'pool' ? (
            <div className="gws-compat-box">
              <span className="a3-small a3-t2">现有兼容配置</span>
              <span className="gws-compat-val">{data.pools.find((pool) => pool.id === poolId)?.name || poolId || '未记录模型池'}</span>
              <span className="a3-small a3-t3">模型池不再作为新配置入口；点击保存前，现有设置保持不变。</span>
            </div>
          ) : null}

          {source === 'model' ? (
            <>
              <div className="gws-model-fields">
                <label className="gws-field" htmlFor="gws-model-search">
                  <span>快速筛选</span>
                  <input
                    id="gws-model-search"
                    className="gws-control"
                    type="search"
                    disabled={saveUncertain}
                    value={modelQuery}
                    placeholder="按模型名或标识筛选"
                    onChange={(event) => setModelQuery(event.target.value)}
                  />
                </label>
                <label className="gws-field" htmlFor="gws-model-select">
                  <span>生效公开模型</span>
                  <select
                    id="gws-model-select"
                    className="gws-control"
                    disabled={saveUncertain}
                    value={modelName}
                    onChange={(event) => changeSelection(() => setModelName(event.target.value))}
                  >
                    <option value="">请选择一个模型</option>
                    {modelOptions.map((model) => (
                      <option key={model.id} value={model.publicId}>{model.name}</option>
                    ))}
                  </select>
                </label>
              </div>
              {data.models.length === 0 ? (
                <p className="gws-field-hint">
                  {modelQuery
                    ? `没有匹配「${modelQuery}」的启用中对话模型，换个关键字试试。`
                    : '当前没有启用的对话类公开模型，请先去「公开模型」启用一个。'}
                </p>
              ) : data.modelTotal > data.models.length ? (
                <p className="gws-field-hint">
                  共 {data.modelTotal} 个可选模型，当前列出前 {data.models.length} 个，输入关键字可缩小范围。
                </p>
              ) : null}
            </>
          ) : null}

          {testResult ? (
            <div className={`a3-notice gws-inline-notice ${testResult.ok ? 'is-ok' : 'is-err'}`} role="status">
              <span className="a3-grow">{testResult.message}</span>
            </div>
          ) : (
            <div className={`a3-notice gws-inline-notice ${dirty ? '' : 'is-neutral'}`} role="status">
              <span className="a3-grow">
                {testing
                  ? testingStage(testElapsed)
                  : dirty
                    ? '测试仅针对已保存配置，请先保存设置后再测试模型调用。'
                    : `测试会发送真实短对话，费用由「${data.teamName || '系统内部'}」团队承担${data.teamIsSystemOwned ? '，不计入业务团队预算' : ''}。`}
              </span>
            </div>
          )}

          <div className="gws-consumers-block">
            <div className="gws-sec-head">
              <h2>受此配置驱动的网关能力</h2>
              <span className="a3-t3 a3-small a3-num">{data.consumers.length} 项</span>
            </div>
            <p className="gws-impact-line">
              影响功能：{data.consumers.length ? data.consumers.map((item) => item.feature).join('、') : '影响范围未记录，请核实后保存'}
            </p>
            {data.consumers.length > 0 ? (
              <ul className="gws-line-list">
                {data.consumers.map((item) => (
                  <li key={item.appCallerCode} className="gws-line-row">
                    <span>{item.feature}</span>
                    <code className="a3-code a3-t3">{item.appCallerCode}</code>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </section>

        <aside className="gws-aside" aria-label="服务与身份">
          <div className="gws-sec-head">
            <h2>服务与身份</h2>
            <span className="a3-tag">只读</span>
          </div>
          <dl className="gws-kv">
            <dt>网关服务地址</dt>
            <dd>
              <code className="a3-code">{data.servingReachable ? data.servingBaseUrl : '服务暂不可达'}</code>
              <small>同一部署内的固定地址，无需填写</small>
            </dd>
            <dt>系统调用用途码</dt>
            <dd>
              <code className="a3-code">{data.appCallerCode}</code>
              <small>网关内部用量与业务用途码分开记账</small>
            </dd>
            <dt>系统密钥</dt>
            <dd>
              <code className="a3-code">{data.credentialPrefix ?? '尚未签发'}</code>
              <small>{CREDENTIAL_TEXT[data.credentialState]}；明文只在服务端，永不下发。</small>
            </dd>
            <dt>归属团队</dt>
            <dd>
              <code className="a3-code">{data.teamName ?? '系统内部'}</code>
              <small>
                {data.teamIsSystemOwned
                  ? '系统专属团队单独计费：不进任何业务团队的预算。'
                  : '系统功能用量与预算归属此团队。'}
              </small>
            </dd>
            <dt>关联设置</dt>
            <dd>
              <Link className="a3-link is-accent" to="/settings">提醒与费用校准</Link>
            </dd>
          </dl>
        </aside>
      </div>
    </div>
  );
}
