import { useEffect, useState } from 'react';
import { BellRing, CheckCircle2, Plus, Send, ShieldAlert, Trash2 } from 'lucide-react';
import { getBarkAlertSettings, saveBarkAlertSettings, testBarkAlert } from '@/lib/api';
import type { BarkDeliveryAudit, SaveBarkDeviceInput } from '@/lib/types';
import { Button, Card, Chip, InlineAlert, Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { GAP, INSET_BLOCK } from '@/lib/surface';
import { FIELD_INPUT, FIELD_LABEL, MONO_META, SECTION_TITLE } from '@/lib/typography';

type EditableDevice = {
  localKey: string;
  id?: string;
  name: string;
  barkKey: string;
  fingerprint?: string;
  enabled: boolean;
};

export function BarkAlertCenterCard() {
  let canWrite = true;
  try {
    const auth = useAuth();
    canWrite = canUseCapability(auth.tenant?.role, 'configWrite');
  } catch {
    canWrite = true;
  }

  const [loaded, setLoaded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [serverUrl, setServerUrl] = useState('https://api.day.app');
  const [group, setGroup] = useState('MAP System-LLMGW');
  const [consoleBaseUrl, setConsoleBaseUrl] = useState('');
  const [notifyOnPocketSwitch, setNotifyOnPocketSwitch] = useState(true);
  const [notifyOnUpstreamFailover, setNotifyOnUpstreamFailover] = useState(true);
  const [notifyOnAllUnavailable, setNotifyOnAllUnavailable] = useState(true);
  const [notifyOnRefillRecovered, setNotifyOnRefillRecovered] = useState(true);
  const [notifyOnCallerAnomaly, setNotifyOnCallerAnomaly] = useState(true);
  const [anomalyWindowMinutes, setAnomalyWindowMinutes] = useState(10);
  const [anomalyMinFailures, setAnomalyMinFailures] = useState(5);
  const [anomalyMinFailureRatePercent, setAnomalyMinFailureRatePercent] = useState(15);
  const [anomalyCooldownMinutes, setAnomalyCooldownMinutes] = useState(30);
  const [notifyOnBusinessInputErrors, setNotifyOnBusinessInputErrors] = useState(false);
  const [cooldownMinutes, setCooldownMinutes] = useState(5);
  const [devices, setDevices] = useState<EditableDevice[]>([]);
  const [deliveries, setDeliveries] = useState<BarkDeliveryAudit[]>([]);

  const [saving, setSaving] = useState(false);
  const [testingKind, setTestingKind] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  async function loadSettings() {
    if (!canWrite) return;
    try {
      const res = await getBarkAlertSettings();
      if (!res.success || !res.data || !Array.isArray(res.data.devices)) {
        setLoaded(true);
        return;
      }
      const d = res.data;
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
      setDevices(
        d.devices.map((dev) => ({
          localKey: dev.id,
          id: dev.id,
          name: dev.name,
          barkKey: '',
          fingerprint: dev.keyFingerprint,
          enabled: dev.enabled,
        })),
      );
      setDeliveries(Array.isArray(d.recentDeliveries) ? d.recentDeliveries : []);
      setLoaded(true);
    } catch {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void loadSettings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canWrite]);

  if (!canWrite) return null;

  function addDeviceRow() {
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
      setFeedback({ tone: 'error', text: res.error?.message || '保存手机提醒设置失败' });
      return;
    }
    setDevices(
      (res.data.devices ?? []).map((dev) => ({
        localKey: dev.id,
        id: dev.id,
        name: dev.name,
        barkKey: '',
        fingerprint: dev.keyFingerprint,
        enabled: dev.enabled,
      })),
    );
    setDeliveries(res.data.recentDeliveries ?? []);
    setFeedback({ tone: 'ok', text: '手机提醒设置已保存生效（设备推送码已加密存储）。' });
  }

  async function handleTestPush(kind: 'pocket_switch' | 'all_unavailable' | 'caller_anomaly') {
    setTestingKind(kind);
    setFeedback(null);
    const res = await testBarkAlert({ kind });
    setTestingKind(null);
    if (!res.success || !res.data) {
      setFeedback({ tone: 'error', text: res.error?.message || '发送测试提醒失败，请先保存至少一台启用的 Bark 设备' });
      return;
    }
    setFeedback({
      tone: res.data.succeededCount === res.data.sentCount ? 'ok' : 'error',
      text: res.data.summary,
    });
    void loadSettings();
  }

  const notifyBackupAndRecovery = notifyOnPocketSwitch || notifyOnRefillRecovered || notifyOnUpstreamFailover;

  return (
    <Card id="bark-alerts" className="lg-gws-card" data-testid="bark-alert-center">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: GAP.normal, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <BellRing size={17} style={{ color: 'var(--accent)' }} />
          <span style={SECTION_TITLE}>手机提醒（Bark）</span>
          <Chip
            label={enabled ? `已开启 · ${devices.filter((d) => d.enabled).length} 台设备` : '未开启'}
            color={enabled ? 'var(--ok)' : 'var(--text-muted)'}
            bg={enabled ? 'var(--ok-bg)' : 'var(--bg-elevated)'}
          />
        </div>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <strong>开启手机提醒</strong>
        </label>
      </div>

      <div style={{ fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>
        常用规则已按推荐值配好，打开开关并贴入手机 Bark 推送码就能用，不用配复杂参数。
      </div>

      {!loaded ? <Spinner size={16} /> : null}
      {feedback ? <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert> : null}

      {/* 3 个新手一看就懂的白话开关 */}
      <div style={{ display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--border-subtle)' }}>
        <label style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 14, padding: '12px 0', borderBottom: '1px solid var(--border-subtle)', cursor: 'pointer' }}>
          <span>
            <strong style={{ display: 'block', fontSize: 'var(--fs-body)', fontWeight: 500 }}>所有线路都不可用时，立刻强提醒</strong>
            <span style={{ display: 'block', marginTop: 2, fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>只有主力与备用全部失败才会响铃，第一时间避免业务停摆。</span>
          </span>
          <input type="checkbox" checked={notifyOnAllUnavailable} onChange={(e) => setNotifyOnAllUnavailable(e.target.checked)} style={{ marginTop: 4 }} />
        </label>

        <label style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 14, padding: '12px 0', borderBottom: '1px solid var(--border-subtle)', cursor: 'pointer' }}>
          <span>
            <strong style={{ display: 'block', fontSize: 'var(--fs-body)', fontWeight: 500 }}>某个业务短时间连续报错时提醒我</strong>
            <span style={{ display: 'block', marginTop: 2, fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>
              同一业务连续出错自动合并发 1 条（{anomalyCooldownMinutes} 分钟内不重复轰炸），告别靠翻日志才发现问题。
            </span>
          </span>
          <input type="checkbox" checked={notifyOnCallerAnomaly} onChange={(e) => setNotifyOnCallerAnomaly(e.target.checked)} style={{ marginTop: 4 }} />
        </label>

        <label style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 14, padding: '12px 0', borderBottom: '1px solid var(--border-subtle)', cursor: 'pointer' }}>
          <span>
            <strong style={{ display: 'block', fontSize: 'var(--fs-body)', fontWeight: 500 }}>余额用完切到备用密钥 / 恢复主力时告诉我</strong>
            <span style={{ display: 'block', marginTop: 2, fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>业务会自动无感切换不中断，手机收到提醒后安排充值即可。</span>
          </span>
          <input
            type="checkbox"
            checked={notifyBackupAndRecovery}
            onChange={(e) => {
              setNotifyOnPocketSwitch(e.target.checked);
              setNotifyOnRefillRecovered(e.target.checked);
              setNotifyOnUpstreamFailover(e.target.checked);
            }}
            style={{ marginTop: 4 }}
          />
        </label>
      </div>

      {/* 接收设备列表 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong style={{ fontSize: 'var(--fs-secondary)' }}>接收手机设备（打开 Bark App 复制推送码或完整链接直接粘贴）</strong>
          <Button size="sm" variant="ghost" onClick={addDeviceRow}>
            <Plus size={13} />添加接收手机
          </Button>
        </div>

        {devices.length === 0 ? (
          <div style={{ ...INSET_BLOCK, fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>
            尚未添加接收设备。点右上角「添加接收手机」，粘贴 Bark 推送码即可。
          </div>
        ) : (
          devices.map((dev, idx) => (
            <div
              key={dev.localKey}
              style={{
                ...INSET_BLOCK,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <input
                type="checkbox"
                checked={dev.enabled}
                aria-label={`启用设备 ${dev.name}`}
                onChange={(e) => setDevices((prev) => prev.map((x, i) => (i === idx ? { ...x, enabled: e.target.checked } : x)))}
              />
              <input
                value={dev.name}
                aria-label={`设备名称 ${idx + 1}`}
                onChange={(e) => setDevices((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))}
                placeholder="设备名称（如：值班运维手机）"
                style={{ ...FIELD_INPUT, width: 180, height: 34 }}
              />
              <input
                type="password"
                autoComplete="new-password"
                value={dev.barkKey}
                aria-label={`Bark 推送码 ${idx + 1}`}
                onChange={(e) => setDevices((prev) => prev.map((x, i) => (i === idx ? { ...x, barkKey: e.target.value } : x)))}
                placeholder={dev.fingerprint ? `已加密保存（${dev.fingerprint}），留空不变` : '粘贴 Bark Key 或 https://api.day.app/xxx/'}
                style={{ ...FIELD_INPUT, flex: '1 1 240px', height: 34 }}
              />
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDevices((prev) => prev.filter((_, i) => i !== idx))}
              >
                <Trash2 size={13} />移除
              </Button>
            </div>
          ))
        )}
      </div>

      {/* 高级选项默认折叠：不吓跑新手，老运维随时可调 */}
      <details>
        <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>
          高级选项（一般不用改：触发门槛、免打扰与 Bark 服务器地址）
        </summary>
        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: GAP.normal }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: GAP.normal }}>
            <label style={FIELD_LABEL}>
              <span>连续报错检测窗口（分钟）</span>
              <input
                type="number"
                min={5}
                max={60}
                aria-label="连续报错检测窗口"
                value={anomalyWindowMinutes}
                onChange={(e) => setAnomalyWindowMinutes(Math.max(5, Number(e.target.value) || 10))}
                style={FIELD_INPUT}
              />
            </label>
            <label style={FIELD_LABEL}>
              <span>最少连续失败次数</span>
              <input
                type="number"
                min={3}
                max={100}
                aria-label="最少连续失败次数"
                value={anomalyMinFailures}
                onChange={(e) => setAnomalyMinFailures(Math.max(3, Number(e.target.value) || 5))}
                style={FIELD_INPUT}
              />
            </label>
            <label style={FIELD_LABEL}>
              <span>最低失败占比（%）</span>
              <input
                type="number"
                min={5}
                max={100}
                aria-label="最低失败占比"
                value={anomalyMinFailureRatePercent}
                onChange={(e) => setAnomalyMinFailureRatePercent(Math.max(5, Number(e.target.value) || 15))}
                style={FIELD_INPUT}
              />
            </label>
            <label style={FIELD_LABEL}>
              <span>同类异常冷却防轰炸（分钟）</span>
              <input
                type="number"
                min={5}
                max={240}
                aria-label="同类异常冷却分钟"
                value={anomalyCooldownMinutes}
                onChange={(e) => setAnomalyCooldownMinutes(Math.max(5, Number(e.target.value) || 30))}
                style={FIELD_INPUT}
              />
            </label>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={notifyOnBusinessInputErrors}
              onChange={(e) => setNotifyOnBusinessInputErrors(e.target.checked)}
            />
            <span>也推送用户输入超长 / 内容审核类 400 错误（默认关闭，仅在概览可见不打扰手机）</span>
          </label>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: GAP.normal }}>
            <label style={FIELD_LABEL}>
              <span>Bark 服务器地址（仅限 HTTPS 公网）</span>
              <input
                aria-label="Bark 服务器地址"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://api.day.app"
                style={FIELD_INPUT}
              />
            </label>
            <label style={FIELD_LABEL}>
              <span>通知分组名</span>
              <input
                aria-label="Bark 通知分组名"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
                placeholder="MAP System-LLMGW"
                style={FIELD_INPUT}
              />
            </label>
            <label style={FIELD_LABEL}>
              <span>同类基础设施通知冷却（分钟）</span>
              <input
                type="number"
                min={1}
                max={120}
                aria-label="防轰炸冷却分钟"
                value={cooldownMinutes}
                onChange={(e) => setCooldownMinutes(Math.max(1, Number(e.target.value) || 5))}
                style={FIELD_INPUT}
              />
            </label>
          </div>
        </div>
      </details>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button
            size="sm"
            disabled={testingKind !== null || saving || devices.length === 0}
            onClick={() => void handleTestPush('caller_anomaly')}
          >
            {testingKind === 'caller_anomaly' ? <Spinner size={14} /> : <Send size={14} />}
            发一条测试提醒
          </Button>
          <Button
            size="sm"
            disabled={testingKind !== null || saving || devices.length === 0}
            onClick={() => void handleTestPush('all_unavailable')}
          >
            {testingKind === 'all_unavailable' ? <Spinner size={14} /> : <ShieldAlert size={14} />}
            测试紧急强响铃
          </Button>
        </div>
        <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
          {saving ? '正在保存…' : '保存提醒设置'}
        </Button>
      </div>

      {deliveries.length > 0 ? (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>
            最近 {deliveries.length} 条推送回执记录
          </summary>
          <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {deliveries.slice(0, 8).map((item) => (
              <div
                key={item.id}
                style={{
                  ...INSET_BLOCK,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: 'var(--fs-secondary)',
                }}
              >
                <span>
                  <CheckCircle2
                    size={13}
                    style={{
                      verticalAlign: -2,
                      marginRight: 6,
                      color: item.localConclusion === 'delivered' ? 'var(--ok)' : 'var(--err)',
                    }}
                  />
                  <strong>{item.title}</strong> · {item.deviceName}
                  <code style={{ ...MONO_META, marginLeft: 6 }}>{item.deviceKeyFingerprint}</code>
                </span>
                <span style={{ color: 'var(--text-muted)' }}>
                  HTTP {item.httpStatus ?? '—'} · {item.elapsedMs}ms · {item.localConclusion}
                </span>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </Card>
  );
}
