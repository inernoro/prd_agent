import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { BellRing, CheckCircle2, ChevronRight, Plus, Send, ShieldAlert, Trash2 } from 'lucide-react';
import { getBarkAlertSettings, saveBarkAlertSettings, testBarkAlert } from '@/lib/api';
import type { BarkAlertSettings, BarkDeliveryAudit, SaveBarkDeviceInput } from '@/lib/types';
import { Spinner } from '@/components/ui';
import { CardsSkeleton, InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import './proactive.css';

type EditableDevice = {
  localKey: string;
  id?: string;
  name: string;
  barkKey: string;
  fingerprint?: string;
  enabled: boolean;
};

export type BarkAlertCenterHandle = {
  save: () => Promise<void>;
};

export type BarkAlertCenterProps = {
  /** 在 /settings A3 纯平页签内嵌时去掉外层容器，贴边纯平排布 */
  flat?: boolean;
  /** 由外层页头承载唯一主按钮「保存提醒设置」时隐藏内部主按钮 */
  hidePrimaryAction?: boolean;
  /** 同步保存忙态给外层页头按钮 */
  onBusyChange?: (saving: boolean) => void;
};

function mapDevices(d: BarkAlertSettings | null): EditableDevice[] {
  if (!d || !Array.isArray(d.devices)) return [];
  return d.devices.map((dev) => ({
    localKey: dev.id,
    id: dev.id,
    name: dev.name,
    barkKey: '',
    fingerprint: dev.keyFingerprint,
    enabled: dev.enabled,
  }));
}

export const BarkAlertCenterCard = forwardRef<BarkAlertCenterHandle, BarkAlertCenterProps>(function BarkAlertCenterCard(
  { flat = false, hidePrimaryAction = false, onBusyChange },
  ref,
) {
  let canWrite = true;
  let tenantId: string | undefined;
  try {
    const auth = useAuth();
    canWrite = canUseCapability(auth.tenant?.role, 'configWrite');
    tenantId = auth.tenant?.id;
  } catch {
    canWrite = true;
    tenantId = undefined;
  }

  const cacheKey = `bark-alert-settings:${tenantId ?? 'default'}`;
  const [initialCache] = useState<BarkAlertSettings | null>(() =>
    canWrite ? readViewCache<BarkAlertSettings>(cacheKey)?.value ?? null : null,
  );

  const [loaded, setLoaded] = useState<boolean>(() => Boolean(initialCache));
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const userEdited = useRef(false);
  const loadSeq = useRef(0);

  const [enabled, setEnabled] = useState<boolean>(() => Boolean(initialCache?.enabled));
  const [serverUrl, setServerUrl] = useState<string>(() => initialCache?.serverUrl || 'https://api.day.app');
  const [group, setGroup] = useState<string>(() => initialCache?.group || 'MAP System-LLMGW');
  const [consoleBaseUrl, setConsoleBaseUrl] = useState<string>(
    () => initialCache?.consoleBaseUrl || (typeof window !== 'undefined' ? window.location.origin : ''),
  );
  const [notifyOnPocketSwitch, setNotifyOnPocketSwitch] = useState<boolean>(() => initialCache ? initialCache.notifyOnPocketSwitch !== false : true);
  const [notifyOnUpstreamFailover, setNotifyOnUpstreamFailover] = useState<boolean>(() => initialCache ? initialCache.notifyOnUpstreamFailover !== false : true);
  const [notifyOnAllUnavailable, setNotifyOnAllUnavailable] = useState<boolean>(() => initialCache ? initialCache.notifyOnAllUnavailable !== false : true);
  const [notifyOnRefillRecovered, setNotifyOnRefillRecovered] = useState<boolean>(() => initialCache ? initialCache.notifyOnRefillRecovered !== false : true);
  const [notifyOnCallerAnomaly, setNotifyOnCallerAnomaly] = useState<boolean>(() => initialCache ? initialCache.notifyOnCallerAnomaly !== false : true);
  const [anomalyWindowMinutes, setAnomalyWindowMinutes] = useState<number>(() => initialCache?.anomalyWindowMinutes ?? 10);
  const [anomalyMinFailures, setAnomalyMinFailures] = useState<number>(() => initialCache?.anomalyMinFailures ?? 5);
  const [anomalyMinFailureRatePercent, setAnomalyMinFailureRatePercent] = useState<number>(() => initialCache?.anomalyMinFailureRatePercent ?? 15);
  const [anomalyCooldownMinutes, setAnomalyCooldownMinutes] = useState<number>(() => initialCache?.anomalyCooldownMinutes ?? 30);
  const [notifyOnBusinessInputErrors, setNotifyOnBusinessInputErrors] = useState<boolean>(() => Boolean(initialCache?.notifyOnBusinessInputErrors));
  const [cooldownMinutes, setCooldownMinutes] = useState<number>(() => initialCache?.cooldownMinutes ?? 5);
  const [devices, setDevices] = useState<EditableDevice[]>(() => mapDevices(initialCache));
  const [deliveries, setDeliveries] = useState<BarkDeliveryAudit[]>(() =>
    Array.isArray(initialCache?.recentDeliveries) ? initialCache.recentDeliveries : [],
  );

  const [saving, setSaving] = useState(false);
  const [testingKind, setTestingKind] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [lastTestReceipt, setLastTestReceipt] = useState<{
    kind: 'pocket_switch' | 'all_unavailable' | 'caller_anomaly';
    ok: boolean;
    summary: string;
  } | null>(null);

  const applyServerData = useCallback((d: BarkAlertSettings, preserveUnsavedEdits: boolean) => {
    setDeliveries(Array.isArray(d.recentDeliveries) ? d.recentDeliveries : []);
    if (preserveUnsavedEdits && userEdited.current) return;
    setEnabled(Boolean(d.enabled));
    setServerUrl(d.serverUrl || 'https://api.day.app');
    setGroup(d.group || 'MAP System-LLMGW');
    setConsoleBaseUrl(d.consoleBaseUrl || (typeof window !== 'undefined' ? window.location.origin : ''));
    setNotifyOnPocketSwitch(d.notifyOnPocketSwitch !== false);
    setNotifyOnUpstreamFailover(d.notifyOnUpstreamFailover !== false);
    setNotifyOnAllUnavailable(d.notifyOnAllUnavailable !== false);
    setNotifyOnRefillRecovered(d.notifyOnRefillRecovered !== false);
    setNotifyOnCallerAnomaly(d.notifyOnCallerAnomaly !== false);
    setAnomalyWindowMinutes(d.anomalyWindowMinutes ?? 10);
    setAnomalyMinFailures(d.anomalyMinFailures ?? 5);
    setAnomalyMinFailureRatePercent(d.anomalyMinFailureRatePercent ?? 15);
    setAnomalyCooldownMinutes(d.anomalyCooldownMinutes ?? 30);
    setNotifyOnBusinessInputErrors(Boolean(d.notifyOnBusinessInputErrors));
    setCooldownMinutes(d.cooldownMinutes ?? 5);
    setDevices(mapDevices(d));
  }, []);

  const loadSettings = useCallback(async (preserveUnsavedEdits = false) => {
    if (!canWrite) return;
    const seq = ++loadSeq.current;
    setRefreshing(true);
    setLoadError(null);
    try {
      const res = await getBarkAlertSettings();
      if (loadSeq.current !== seq) return;
      setRefreshing(false);
      if (!res.success || !res.data || !Array.isArray(res.data.devices)) {
        if (!loaded) setLoadError(res.error?.message || '读取手机提醒设置失败，请重试');
        return;
      }
      writeViewCache(cacheKey, res.data);
      applyServerData(res.data, preserveUnsavedEdits);
      setLoaded(true);
    } catch {
      if (loadSeq.current !== seq) return;
      setRefreshing(false);
      if (!loaded) setLoadError('手机提醒设置读取中断，请检查网络后重试');
    }
  }, [applyServerData, cacheKey, canWrite, loaded]);

  useEffect(() => {
    void loadSettings(Boolean(initialCache));
    return () => {
      loadSeq.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canWrite, cacheKey]);

  useEffect(() => {
    onBusyChange?.(saving);
  }, [onBusyChange, saving]);

  function addDeviceRow() {
    userEdited.current = true;
    setDevices((prev) => [
      ...prev,
      {
        localKey: `new-${Date.now()}-${prev.length}`,
        name: prev.length === 0 ? '值班负责人 iPhone' : `接收设备 ${prev.length + 1}`,
        barkKey: '',
        enabled: true,
      },
    ]);
  }

  async function handleSave() {
    if (!canWrite || saving) return;
    setSaving(true);
    setFeedback(null);
    const payloadDevices: SaveBarkDeviceInput[] = devices.map((d) => ({
      id: d.id,
      name: d.name.trim(),
      barkKey: d.barkKey.trim() || undefined,
      enabled: d.enabled,
    }));
    const res = await saveBarkAlertSettings({
      enabled,
      serverUrl: serverUrl.trim() || 'https://api.day.app',
      group: group.trim() || 'MAP System-LLMGW',
      consoleBaseUrl: consoleBaseUrl.trim() || undefined,
      notifyOnPocketSwitch,
      notifyOnUpstreamFailover,
      notifyOnAllUnavailable,
      notifyOnRefillRecovered,
      notifyOnCallerAnomaly,
      anomalyWindowMinutes,
      anomalyMinFailures,
      anomalyMinFailureRatePercent,
      anomalyCooldownMinutes,
      notifyOnBusinessInputErrors,
      cooldownMinutes,
      devices: payloadDevices,
    });
    setSaving(false);
    if (!res.success || !res.data) {
      setFeedback({ tone: 'err', text: res.error?.message || '保存手机提醒设置失败' });
      return;
    }
    userEdited.current = false;
    writeViewCache(cacheKey, res.data);
    setDevices(mapDevices(res.data));
    setDeliveries(res.data.recentDeliveries ?? []);
    setFeedback({ tone: 'ok', text: '手机提醒设置已保存生效（设备推送码已加密存储）。' });
  }

  useImperativeHandle(ref, () => ({ save: handleSave }));

  async function handleTestPush(kind: 'pocket_switch' | 'all_unavailable' | 'caller_anomaly') {
    if (!canWrite || testingKind !== null || saving) return;
    setTestingKind(kind);
    setFeedback(null);
    const res = await testBarkAlert({ kind });
    setTestingKind(null);
    if (!res.success || !res.data) {
      const msg = res.error?.message || '发送测试提醒失败，请先保存至少一台启用的 Bark 设备';
      setLastTestReceipt({ kind, ok: false, summary: msg });
      setFeedback({ tone: 'err', text: msg });
      return;
    }
    const ok = res.data.succeededCount === res.data.sentCount && res.data.sentCount > 0;
    setLastTestReceipt({ kind, ok, summary: res.data.summary });
    setFeedback({
      tone: ok ? 'ok' : 'err',
      text: res.data.summary,
    });
    void loadSettings(true);
  }

  if (!canWrite) {
    if (!flat) return null;
    return (
      <div className="a3-notice is-neutral" role="status">
        <span className="a3-grow">配置手机提醒需要租户管理员权限；你可以继续查看「补齐模型单价」或切换「外观主题」。</span>
      </div>
    );
  }

  if (!loaded) {
    if (loadError) {
      return (
        <div className="a3-notice is-err" role="alert">
          <span className="a3-grow">{loadError}</span>
          <button type="button" className="a3-btn is-sm" onClick={() => void loadSettings(false)}>
            重新读取
          </button>
        </div>
      );
    }
    return <CardsSkeleton count={2} a3={!flat} label="正在读取手机提醒设置" />;
  }

  const notifyBackupAndRecovery = notifyOnPocketSwitch || notifyOnRefillRecovered || notifyOnUpstreamFailover;
  const enabledRulesCount = [notifyOnAllUnavailable, notifyOnCallerAnomaly, notifyBackupAndRecovery].filter(Boolean).length;
  const activeDevicesCount = devices.filter((d) => d.enabled).length;

  function computePhonePreview() {
    if (lastTestReceipt?.ok) {
      if (lastTestReceipt.kind === 'all_unavailable') {
        return {
          status: '测试已送达',
          title: '[测试·紧急强响铃] 所有线路不可用演练告警已送达',
          body: '你的值班设备已收到忽略静音的紧急强提醒；真出全线故障时会第一时间响铃并附带排障入口。',
        };
      }
      return {
        status: '测试已送达',
        title: `[测试] 手机提醒通道畅通，当前已开启 ${enabledRulesCount} 项规则`,
        body: '你的值班设备已成功收到这条测试推送，真出异常时会附带直达失败记录的排障链接。',
      };
    }
    if (lastTestReceipt && !lastTestReceipt.ok) {
      return {
        status: '测试未送达',
        title: '测试推送未能送达接收设备',
        body: lastTestReceipt.summary,
      };
    }
    if (!enabled) {
      return {
        status: '提醒未开启',
        title: '手机提醒当前处于关闭状态',
        body: '打开左侧「开启手机提醒」开关并保存接收设备后，异常与切备用通知将自动推送到这里。',
      };
    }
    if (notifyOnCallerAnomaly) {
      return {
        status: '刚刚',
        title: `「缺陷描述润色」刚刚连续报错 ${anomalyMinFailures} 次`,
        body: `原因：上游太忙限流，已自动合并推送（${anomalyCooldownMinutes} 分钟内不重复轰炸）。点这条消息可直接打开对应失败记录。`,
      };
    }
    if (notifyOnAllUnavailable) {
      return {
        status: '刚刚',
        title: '[紧急强提醒] 主力与备用线路全部不可用',
        body: '主力密钥与备用线路均探测失败，请立即检查上游状态与密钥余额，避免业务停摆。',
      };
    }
    if (notifyBackupAndRecovery) {
      return {
        status: '刚刚',
        title: '主账号余额用完，已无感切到 2 号备用密钥',
        body: '当前业务未中断，安排充值后网关会在下次探测或刷新时间自动切回主力密钥。',
      };
    }
    return {
      status: '未勾选规则',
      title: '尚未开启任何提醒规则',
      body: '打开左侧任意一项紫胶囊开关，这里会实时预览手机上收到的推送内容。',
    };
  }

  const preview = computePhonePreview();

  const content = (
    <div id="bark-alerts" className="pg-alerts-root" data-testid="bark-alert-center">
      {!flat ? (
        <div className="pg-alerts-head">
          <div className="pg-alerts-head-title">
            <BellRing size={17} style={{ color: 'var(--accent)' }} aria-hidden="true" />
            <span>手机提醒（Bark）</span>
            <span className={enabled ? 'a3-tag is-ok' : 'a3-tag'}>
              {enabled ? `已开启 · ${activeDevicesCount} 台设备` : '未开启'}
            </span>
            {refreshing ? <InlineRefreshBadge label="正在同步手机提醒设置" /> : null}
          </div>
          {!hidePrimaryAction ? (
            <button
              type="button"
              className="a3-btn is-primary"
              data-a3="save-alerts-btn"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? '正在保存…' : '保存提醒设置'}
            </button>
          ) : null}
        </div>
      ) : null}

      {feedback ? (
        <div
          className={`a3-notice ${feedback.tone === 'ok' ? 'is-ok' : 'is-err'}`}
          role={feedback.tone === 'ok' ? 'status' : 'alert'}
          data-a3="alerts-saved-notice"
        >
          <span className="a3-grow">{feedback.text}</span>
        </div>
      ) : null}

      <div className="pg-alerts-grid">
        {/* 左列：总开关 + 3 个紫胶囊白话开关 + 接收设备 + 折叠高级选项 */}
        <section className="pg-alerts-left">
          <div className="pg-col-head">
            <div className="pg-col-head-end">
              <h2>什么情况发手机提醒</h2>
              {flat && refreshing ? <InlineRefreshBadge label="正在同步手机提醒设置" /> : null}
            </div>
            <div className="pg-col-head-end">
              <span className="a3-small a3-t2">
                {enabled ? `总开关已开 · ${activeDevicesCount} 台设备` : '总开关未开'}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label="开启手机提醒"
                className="pg-switch"
                data-a3="sw-master"
                onClick={() => {
                  userEdited.current = true;
                  setLastTestReceipt(null);
                  setEnabled((v) => !v);
                }}
              />
            </div>
          </div>

          <div className="pg-switch-list">
            <div className="pg-switch-row">
              <div className="pg-switch-text">
                <span className="pg-switch-title">所有线路都不可用时，立刻强提醒</span>
                <span className="pg-switch-desc">只有主力与备用全部失败才会响铃，第一时间避免业务停摆。</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={notifyOnAllUnavailable}
                aria-label="所有线路都不可用时立刻强提醒"
                className="pg-switch"
                data-a3="sw-critical"
                onClick={() => {
                  userEdited.current = true;
                  setLastTestReceipt(null);
                  setNotifyOnAllUnavailable((v) => !v);
                }}
              />
            </div>

            <div className="pg-switch-row">
              <div className="pg-switch-text">
                <span className="pg-switch-title">某个业务短时间连续报错时提醒我</span>
                <span className="pg-switch-desc">
                  同一业务连续出错自动合并成 1 条提醒（{anomalyCooldownMinutes} 分钟内不重复轰炸），告别靠翻日志才发现问题。
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={notifyOnCallerAnomaly}
                aria-label="某个业务短时间连续报错时提醒我"
                className="pg-switch"
                data-a3="sw-anomaly"
                onClick={() => {
                  userEdited.current = true;
                  setLastTestReceipt(null);
                  setNotifyOnCallerAnomaly((v) => !v);
                }}
              />
            </div>

            <div className="pg-switch-row">
              <div className="pg-switch-text">
                <span className="pg-switch-title">余额用完切到备用密钥 / 充值恢复时告诉我</span>
                <span className="pg-switch-desc">业务会自动无感切换不中断，手机收到提醒后安排充值即可。</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={notifyBackupAndRecovery}
                aria-label="余额用完切到备用密钥或充值恢复时告诉我"
                className="pg-switch"
                data-a3="sw-failover"
                onClick={() => {
                  userEdited.current = true;
                  setLastTestReceipt(null);
                  const next = !notifyBackupAndRecovery;
                  setNotifyOnPocketSwitch(next);
                  setNotifyOnRefillRecovered(next);
                  setNotifyOnUpstreamFailover(next);
                }}
              />
            </div>
          </div>

          <div className="pg-devices-section">
            <div className="pg-devices-head">
              <span className="pg-devices-title">接收设备（粘贴 Bark 推送码或完整链接）</span>
              <button type="button" className="a3-btn is-sm is-ghost" onClick={addDeviceRow}>
                <Plus size={13} aria-hidden="true" />
                添加接收手机
              </button>
            </div>

            {devices.length === 0 ? (
              <div className="pg-device-row">
                <span className="a3-t2">尚未添加接收设备。点击「添加接收手机」粘贴 Bark 推送码即可。</span>
              </div>
            ) : (
              devices.map((dev, idx) => (
                <div key={dev.localKey} className="pg-device-row">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={dev.enabled}
                    aria-label={`启用设备 ${dev.name || idx + 1}`}
                    className="pg-switch is-sm"
                    onClick={() => {
                      userEdited.current = true;
                      setDevices((prev) => prev.map((x, i) => (i === idx ? { ...x, enabled: !x.enabled } : x)));
                    }}
                  />
                  <input
                    value={dev.name}
                    aria-label={`设备名称 ${idx + 1}`}
                    onChange={(e) => {
                      userEdited.current = true;
                      setDevices((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)));
                    }}
                    placeholder="设备名称（如：值班 iPhone）"
                    className="a3-input pg-device-name-input"
                  />
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={dev.barkKey}
                    aria-label={`Bark 推送码 ${idx + 1}`}
                    onChange={(e) => {
                      userEdited.current = true;
                      setDevices((prev) => prev.map((x, i) => (i === idx ? { ...x, barkKey: e.target.value } : x)));
                    }}
                    placeholder={dev.fingerprint ? `已加密保存（${dev.fingerprint}），留空不变` : '粘贴 Bark Key 或 https://api.day.app/xxx/'}
                    className="a3-input pg-device-key-input"
                  />
                  {dev.fingerprint ? <span className="pg-device-fp">{dev.fingerprint}</span> : null}
                  <button
                    type="button"
                    className="a3-btn is-sm is-ghost is-danger"
                    onClick={() => {
                      userEdited.current = true;
                      setDevices((prev) => prev.filter((_, i) => i !== idx));
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    移除
                  </button>
                </div>
              ))
            )}
          </div>

          <details className="pg-details" data-a3="bark-advanced">
            <summary>
              <ChevronRight size={14} className="pg-details-chev" aria-hidden="true" />
              <span>高级选项（一般不用改：触发门槛、免打扰与 Bark 服务器地址）</span>
            </summary>
            <div className="pg-details-body">
              <div className="pg-adv-stack">
                <div className="pg-adv-grid">
                  <label className="a3-field">
                    <span>连续报错检测窗口（分钟）</span>
                    <input
                      type="number"
                      min={5}
                      max={60}
                      aria-label="连续报错检测窗口"
                      value={anomalyWindowMinutes}
                      onChange={(e) => {
                        userEdited.current = true;
                        setAnomalyWindowMinutes(Math.max(5, Number(e.target.value) || 10));
                      }}
                      className="a3-input"
                    />
                  </label>
                  <label className="a3-field">
                    <span>最少连续失败次数</span>
                    <input
                      type="number"
                      min={3}
                      max={100}
                      aria-label="最少连续失败次数"
                      value={anomalyMinFailures}
                      onChange={(e) => {
                        userEdited.current = true;
                        setAnomalyMinFailures(Math.max(3, Number(e.target.value) || 5));
                      }}
                      className="a3-input"
                    />
                  </label>
                  <label className="a3-field">
                    <span>最低失败占比（%）</span>
                    <input
                      type="number"
                      min={5}
                      max={100}
                      aria-label="最低失败占比"
                      value={anomalyMinFailureRatePercent}
                      onChange={(e) => {
                        userEdited.current = true;
                        setAnomalyMinFailureRatePercent(Math.max(5, Number(e.target.value) || 15));
                      }}
                      className="a3-input"
                    />
                  </label>
                  <label className="a3-field">
                    <span>同类异常冷却防轰炸（分钟）</span>
                    <input
                      type="number"
                      min={5}
                      max={240}
                      aria-label="同类异常冷却分钟"
                      value={anomalyCooldownMinutes}
                      onChange={(e) => {
                        userEdited.current = true;
                        setAnomalyCooldownMinutes(Math.max(5, Number(e.target.value) || 30));
                      }}
                      className="a3-input"
                    />
                  </label>
                </div>

                <div className="pg-switch-row is-compact" style={{ borderBottom: 0 }}>
                  <span className="a3-small a3-t2">也推送用户输入超长 / 内容审核类 400 错误（默认关闭，仅在概览可见）</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={notifyOnBusinessInputErrors}
                    aria-label="也推送用户输入超长或内容审核类 400 错误"
                    className="pg-switch is-sm"
                    onClick={() => {
                      userEdited.current = true;
                      setNotifyOnBusinessInputErrors((v) => !v);
                    }}
                  />
                </div>

                <div className="pg-adv-grid">
                  <label className="a3-field">
                    <span>Bark 服务器地址（仅限 HTTPS 公网）</span>
                    <input
                      aria-label="Bark 服务器地址"
                      value={serverUrl}
                      onChange={(e) => {
                        userEdited.current = true;
                        setServerUrl(e.target.value);
                      }}
                      placeholder="https://api.day.app"
                      className="a3-input"
                    />
                  </label>
                  <label className="a3-field">
                    <span>通知分组名</span>
                    <input
                      aria-label="Bark 通知分组名"
                      value={group}
                      onChange={(e) => {
                        userEdited.current = true;
                        setGroup(e.target.value);
                      }}
                      placeholder="MAP System-LLMGW"
                      className="a3-input"
                    />
                  </label>
                  <label className="a3-field">
                    <span>同类基础设施通知冷却（分钟）</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      aria-label="防轰炸冷却分钟"
                      value={cooldownMinutes}
                      onChange={(e) => {
                        userEdited.current = true;
                        setCooldownMinutes(Math.max(1, Number(e.target.value) || 5));
                      }}
                      className="a3-input"
                    />
                  </label>
                </div>
              </div>
            </div>
          </details>
        </section>

        {/* 右列：手机上收到的样子实时预览 + 测试推送 + 回执折叠 */}
        <section className="pg-alerts-right">
          <div className="pg-col-head">
            <h2>手机上收到的样子</h2>
            <button
              type="button"
              className="a3-btn is-sm"
              data-a3="send-test-push"
              disabled={testingKind !== null || saving || devices.length === 0}
              onClick={() => void handleTestPush('caller_anomaly')}
            >
              {testingKind === 'caller_anomaly' ? <Spinner size={13} /> : <Send size={13} aria-hidden="true" />}
              发一条测试提醒
            </button>
          </div>

          <div className="pg-phone-card" data-a3="phone-preview" data-testid="bark-phone-preview">
            <div className="pg-phone-top">
              <span>{group || 'LLM Gateway'} · 手机提醒</span>
              <span data-a3="phone-preview-status">{preview.status}</span>
            </div>
            <div className="pg-phone-title">{preview.title}</div>
            <div className="pg-phone-body">{preview.body}</div>
          </div>

          <div className="pg-phone-actions">
            <button
              type="button"
              className="a3-btn is-sm is-ghost"
              data-a3="send-critical-push"
              disabled={testingKind !== null || saving || devices.length === 0}
              onClick={() => void handleTestPush('all_unavailable')}
            >
              {testingKind === 'all_unavailable' ? <Spinner size={13} /> : <ShieldAlert size={13} aria-hidden="true" />}
              测试紧急强响铃
            </button>
            {!hidePrimaryAction && flat ? (
              <button
                type="button"
                className="a3-btn is-primary"
                data-a3="save-alerts-btn"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? '正在保存…' : '保存提醒设置'}
              </button>
            ) : null}
          </div>

          {lastTestReceipt ? (
            <p className={`a3-small ${lastTestReceipt.ok ? 'a3-ok' : 'a3-err'}`} style={{ margin: '10px 0 0' }}>
              {lastTestReceipt.summary}
            </p>
          ) : null}

          {deliveries.length > 0 ? (
            <details className="pg-details">
              <summary>
                <ChevronRight size={14} className="pg-details-chev" aria-hidden="true" />
                <span>最近 {deliveries.length} 条推送回执记录</span>
              </summary>
              <div className="pg-details-body">
                {deliveries.slice(0, 8).map((item) => (
                  <div key={item.id} className="pg-delivery-row">
                    <span>
                      <CheckCircle2
                        size={13}
                        aria-hidden="true"
                        style={{
                          verticalAlign: -2,
                          marginRight: 6,
                          color: item.localConclusion === 'delivered' ? 'var(--ok)' : 'var(--err)',
                        }}
                      />
                      <strong>{item.title}</strong> · {item.deviceName}
                      <code className="a3-code a3-t3" style={{ marginLeft: 6 }}>{item.deviceKeyFingerprint}</code>
                    </span>
                    <span className="a3-t3 a3-num">
                      HTTP {item.httpStatus ?? '—'} · {item.elapsedMs}ms · {item.localConclusion}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </section>
      </div>
    </div>
  );

  if (flat) return content;

  return <div className="pg-alerts-flat-card">{content}</div>;
});
