import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { getLogicalModels, updateLogicalModel } from '@/lib/api';
import type { GatewayAppCaller, LogicalModelItem } from '@/lib/types';
import { appCallerDefaultModel, callerModelWorkspaceHref } from '@/lib/appCallerDefaultModel';
import { Button } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { FIELD_INPUT } from '@/lib/typography';
import { formatStrategyLabel } from '@/components/a3/FlatPoolWorkbench';

const DefaultsContext = createContext<{ models: LogicalModelItem[] | null; failed: boolean; returnSearch: string; reload: () => void }>({ models: null, failed: false, returnSearch: '', reload: () => {} });
export function AppCallerDefaultsProvider({ children, returnSearch }: { children: ReactNode; returnSearch: string }) {
  const [models, setModels] = useState<LogicalModelItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let alive = true;
    setFailed(false);
    setModels(null);
    getLogicalModels().then(result => {
      if (!alive) return;
      if (result.success) setModels(result.data.items); else { setModels(null); setFailed(true); }
    }).catch(() => { if (alive) { setModels(null); setFailed(true); } });
    return () => { alive = false; };
  }, [revision]);
  return <DefaultsContext.Provider value={{ models, failed, returnSearch, reload: () => setRevision(value => value + 1) }}>{children}</DefaultsContext.Provider>;
}

export function AppCallerDefaultModel({ item }: { item: Pick<GatewayAppCaller, 'appCallerCode' | 'requestType'> }) {
  const { models, failed, returnSearch, reload } = useContext(DefaultsContext);
  let canBindPool = false;
  try {
    const auth = useAuth();
    canBindPool = canUseCapability(auth.tenant?.role, 'configWrite');
  } catch {
    canBindPool = false;
  }
  const [switching, setSwitching] = useState(false);
  const [bindErr, setBindErr] = useState<string | null>(null);

  if (failed) return <div className="lg-app-caller-stack"><span>默认模型读取失败</span><Button size="sm" variant="ghost" onClick={reload}>重新读取</Button></div>;
  if (!models) return <span>正在读取默认模型…</span>;
  const { model, source, allowed } = appCallerDefaultModel(models, item.appCallerCode, item.requestType);
  const compatiblePools = models.filter(
    (m) => m.enabled && m.modelType.toLowerCase() === item.requestType.toLowerCase(),
  );
  const typeDefault = compatiblePools.find((m) => m.isDefaultForType);

  async function handleQuickSwitch(nextPoolId: string) {
    if (!models || switching) return;
    setSwitching(true);
    setBindErr(null);
    try {
      if (!nextPoolId) {
        if (source === 'caller' && model) {
          const kept = model.defaultForAppCallerCodes.filter(
            (c) => c.toLowerCase() !== item.appCallerCode.toLowerCase(),
          );
          const res = await updateLogicalModel(model.id, { defaultForAppCallerCodes: kept });
          if (!res.success) {
            setBindErr(res.error?.message || '解除专属绑池失败');
            return;
          }
        }
        reload();
        return;
      }

      const target = models.find((m) => m.id === nextPoolId);
      if (!target) return;
      const nextClaims = Array.from(new Set([...target.defaultForAppCallerCodes, item.appCallerCode]));
      const needsAllow = target.allowedAppCallerCodes.length > 0
        && !target.allowedAppCallerCodes.some((c) => c.toLowerCase() === item.appCallerCode.toLowerCase());
      const res = await updateLogicalModel(target.id, {
        defaultForAppCallerCodes: nextClaims,
        ...(needsAllow ? { allowedAppCallerCodes: [...target.allowedAppCallerCodes, item.appCallerCode] } : {}),
      });
      if (!res.success) {
        setBindErr(res.error?.message || '切换对接模型池失败');
        return;
      }
      reload();
    } finally {
      setSwitching(false);
    }
  }

  return <div className="lg-app-caller-stack">
    <strong>{model?.name || model?.publicId || '未配置默认模型'}</strong>
    {canBindPool && compatiblePools.length > 0 ? (
      <select
        aria-label={`${item.appCallerCode} 直接对接模型池`}
        disabled={switching}
        value={source === 'caller' && model ? model.id : ''}
        onChange={(e) => void handleQuickSwitch(e.target.value)}
        style={{ ...FIELD_INPUT, height: 32, maxWidth: 250, fontSize: 'var(--fs-secondary)' }}
      >
        <option value="">
          沿用用途默认{typeDefault ? `（${typeDefault.name}）` : ''}
        </option>
        {compatiblePools.map((p) => (
          <option key={p.id} value={p.id}>
            专属绑池：{p.name}（{p.offerings.length}上游 · {formatStrategyLabel(p.routingStrategy)}）
          </option>
        ))}
      </select>
    ) : null}
    <span>{model ? source === 'caller' ? '此调用方专属默认' : '沿用用途默认' : '未点名模型的请求无默认目标'}</span>
    {!allowed ? <span className="lg-app-caller-warning">模型未允许此调用方</span> : null}
    {bindErr ? <span className="lg-app-caller-warning">{bindErr}</span> : null}
    <Link className="lg-text-link" to={callerModelWorkspaceHref(item.appCallerCode, item.requestType, returnSearch)}>查看默认模型</Link>
  </div>;
}

export function AppCallerPromptPolicyLink({ item }: { item: GatewayAppCaller }) {
  const { returnSearch } = useContext(DefaultsContext);
  return <Link to={`/app-callers/${encodeURIComponent(item.id)}/prompt-policy?${new URLSearchParams({ callerReturn: returnSearch })}`}>提示词策略</Link>;
}
