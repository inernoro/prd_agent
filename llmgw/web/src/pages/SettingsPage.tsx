import { useCallback, useEffect, useRef, useState } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { getUnpricedModels } from '@/lib/api';
import type { UnpricedModelsResponse } from '@/lib/types';
import { PageHead, useQuery } from '@/components/a3/kit';
import { BarkAlertCenterCard, type BarkAlertCenterHandle } from '@/components/a3/BarkAlertCenterCard';
import {
  QuickPricingFillPanel,
  type QuickPricingFillHandle,
  type QuickPricingFillMeta,
} from '@/components/a3/QuickPricingFillPanel';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { useThemePreference, type ThemePreference } from '@/lib/theme';
import { invalidateViewCache, readViewCache, writeViewCache } from '@/lib/viewCache';
import '@/components/a3/proactive.css';
import './SettingsPage.css';

type SettingsTab = 'alerts' | 'pricing' | 'appearance';

const THEME_OPTIONS: { value: ThemePreference; label: string; description: string; icon: typeof Monitor }[] = [
  { value: 'system', label: '跟随系统', description: '操作系统切换外观时，控制台同步变化。', icon: Monitor },
  { value: 'light', label: '浅色', description: '使用浅色背景和深色文字。', icon: Sun },
  { value: 'dark', label: '深色', description: '使用深色背景和浅色文字。', icon: Moon },
];

function resolveTab(raw: string | null): SettingsTab {
  if (raw === 'pricing') return 'pricing';
  if (raw === 'appearance') return 'appearance';
  return 'alerts';
}

function summarizeUnpriced(data: UnpricedModelsResponse | null, error: string | null, loading: boolean): QuickPricingFillMeta {
  if (!data || error) {
    return {
      loaded: !loading && !error && data !== null,
      hasError: Boolean(error),
      busy: false,
      remainingCount: 0,
      batchCount: 0,
      coveragePercent: 0,
    };
  }
  const items = Array.isArray(data.items) ? data.items : [];
  const batchCount = items.filter(
    (item) => item.canApplyDirectly && item.modelId && item.suggestedInputPricePerMillion != null && item.suggestedOutputPricePerMillion != null,
  ).length;
  return {
    loaded: true,
    hasError: false,
    busy: false,
    remainingCount: items.length,
    batchCount,
    coveragePercent: Math.min(100, Math.max(0, data.coveragePercent ?? 0)),
  };
}

export function SettingsPage() {
  let canWrite = true;
  let tenantId: string | undefined;
  try {
    const { tenant } = useAuth();
    canWrite = canUseCapability(tenant?.role, 'configWrite');
    tenantId = tenant?.id;
  } catch {
    canWrite = true;
    tenantId = undefined;
  }

  const unpricedCacheKey = `unpriced-models:${tenantId ?? 'default'}`;
  const q = useQuery();
  const tab = resolveTab(q.get('tab'));
  const { preference, resolved, setPreference } = useThemePreference();

  const barkRef = useRef<BarkAlertCenterHandle>(null);
  const pricingRef = useRef<QuickPricingFillHandle>(null);
  const unpricedSeq = useRef(0);

  const [barkBusy, setBarkBusy] = useState(false);
  const [unpricedData, setUnpricedData] = useState<UnpricedModelsResponse | null>(
    () => readViewCache<UnpricedModelsResponse>(unpricedCacheKey)?.value ?? null,
  );
  const [unpricedLoading, setUnpricedLoading] = useState(() => !readViewCache<UnpricedModelsResponse>(unpricedCacheKey));
  const [unpricedRefreshing, setUnpricedRefreshing] = useState(false);
  const [unpricedError, setUnpricedError] = useState<string | null>(null);
  const [pricingMeta, setPricingMeta] = useState<QuickPricingFillMeta>(() =>
    summarizeUnpriced(readViewCache<UnpricedModelsResponse>(unpricedCacheKey)?.value ?? null, null, !readViewCache<UnpricedModelsResponse>(unpricedCacheKey)),
  );

  // 统一在页级获取一次缺价模型清单，页签间切来切去直接复用，不再重复发起二次请求
  const loadUnpriced = useCallback(async () => {
    const seq = ++unpricedSeq.current;
    setUnpricedRefreshing(true);
    setUnpricedError(null);
    const res = await getUnpricedModels().catch(() => ({
      success: false as const,
      data: null,
      error: { code: 'NETWORK_ERROR', message: '缺价模型读取中断，请稍后重试' },
    }));
    if (unpricedSeq.current !== seq) return;
    setUnpricedLoading(false);
    setUnpricedRefreshing(false);
    if (!res.success || !res.data || !Array.isArray(res.data.items)) {
      const msg = res.error?.message || '缺价模型加载失败';
      invalidateViewCache(unpricedCacheKey);
      setUnpricedData(null);
      setUnpricedError(msg);
      setPricingMeta({
        loaded: false,
        hasError: true,
        busy: false,
        remainingCount: 0,
        batchCount: 0,
        coveragePercent: 0,
      });
      return;
    }
    writeViewCache(unpricedCacheKey, res.data);
    setUnpricedData(res.data);
    setUnpricedError(null);
    setPricingMeta((prev) => ({
      ...summarizeUnpriced(res.data, null, false),
      busy: prev.busy,
    }));
  }, [unpricedCacheKey]);

  useEffect(() => {
    void loadUnpriced();
    return () => {
      unpricedSeq.current += 1;
    };
  }, [loadUnpriced]);

  const pageMarker = tab === 'pricing' ? 'pricing-page' : tab === 'appearance' ? 'appearance-page' : 'alerts-page';

  return (
    <div className="a3-page" data-a3={pageMarker} data-ready="true">
      <PageHead
        title="提醒与费用校准"
        meta={<span>常用规则已按推荐值配好，打开开关或点一下即可用</span>}
        actions={
          tab === 'alerts' && canWrite ? (
            <button
              type="button"
              className="a3-btn is-primary"
              data-a3="save-alerts-btn"
              disabled={barkBusy}
              onClick={() => void barkRef.current?.save()}
            >
              {barkBusy ? '正在保存…' : '保存提醒设置'}
            </button>
          ) : tab === 'pricing' && canWrite ? (
            <button
              type="button"
              className="a3-btn is-primary"
              data-a3="fill-all-prices-btn"
              disabled={pricingMeta.busy || pricingMeta.hasError || pricingMeta.batchCount === 0}
              onClick={() => void pricingRef.current?.applyAll()}
            >
              {pricingMeta.loaded && !pricingMeta.hasError && pricingMeta.remainingCount === 0 ? '已全部填好' : '按参考价一键填好'}
            </button>
          ) : null
        }
      />

      <nav className="a3-tabs" role="tablist" aria-label="提醒与费用校准">
        <button
          type="button"
          role="tab"
          className="a3-tab"
          data-a3="tab-alerts"
          aria-selected={tab === 'alerts'}
          onClick={() => q.set({ tab: null })}
        >
          手机提醒（Bark）
        </button>
        <button
          type="button"
          role="tab"
          className="a3-tab"
          data-a3="tab-pricing"
          aria-selected={tab === 'pricing'}
          onClick={() => q.set({ tab: 'pricing' })}
        >
          补齐模型单价
          {pricingMeta.remainingCount > 0 ? <span className="a3-n">{pricingMeta.remainingCount}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          className="a3-tab"
          data-a3="tab-appearance"
          aria-selected={tab === 'appearance'}
          onClick={() => q.set({ tab: 'appearance' })}
        >
          外观主题
        </button>
      </nav>

      <div className="pg-wrap">
        {tab === 'alerts' ? (
          <BarkAlertCenterCard ref={barkRef} flat hidePrimaryAction onBusyChange={setBarkBusy} />
        ) : tab === 'pricing' ? (
          <QuickPricingFillPanel
            ref={pricingRef}
            flat
            showWhenComplete
            hideHeaderAction
            external={{
              data: unpricedData,
              loading: unpricedLoading,
              refreshing: unpricedRefreshing,
              error: unpricedError,
              reload: loadUnpriced,
            }}
            onMetaChange={setPricingMeta}
          />
        ) : (
          <section aria-label="界面外观">
            <div className="pg-col-head">
              <h2>界面外观</h2>
              <span className="a3-small a3-t2">当前显示为{resolved === 'light' ? '浅色' : '深色'}，仅影响当前浏览器</span>
            </div>
            <div className="pg-theme-list" role="radiogroup" aria-label="界面主题">
              {THEME_OPTIONS.map((option) => {
                const Icon = option.icon;
                return (
                  <label
                    key={option.value}
                    className={`pg-theme-option${preference === option.value ? ' is-active' : ''}`}
                  >
                    <input
                      type="radio"
                      name="console-theme"
                      value={option.value}
                      checked={preference === option.value}
                      onChange={() => setPreference(option.value)}
                    />
                    <Icon size={18} aria-hidden="true" />
                    <span>
                      <strong>{option.label}</strong>
                      <small>{option.description}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
