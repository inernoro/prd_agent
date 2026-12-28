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
      cooldownMinutes,
      devices: payloadDevices,
    });
    setSaving(false);
    if (!res.success || !res.data) {
      setFeedback({ tone: 'error', text: res.error?.message || '保存 Bark 告警设置失败' });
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
    setFeedback({ tone: 'ok', text: 'Bark 手机告警设置已保存生效（设备 Key 已加密存储）。' });
  }

  async function handleTestPush(kind: 'pocket_switch' | 'all_unavailable') {
    setTestingKind(kind);
    setFeedback(null);
    const res = await testBarkAlert({ kind });
    setTestingKind(null);
    if (!res.success || !res.data) {
      setFeedback({ tone: 'error', text: res.error?.message || '发送测试推送失败，请先保存至少一台启用的 Bark 设备' });
      return;
    }
    setFeedback({
      tone: res.data.succeededCount === res.data.sentCount ? 'ok' : 'error',
      text: res.data.summary,
    });
    void loadSettings();
  }

  return (
    <Card id="bark-alerts" className="lg-gws-card" data-testid="bark-alert-center">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: GAP.normal, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <BellRing size={17} style={{ color: 'var(--accent)' }} />
          <span style={SECTION_TITLE}>Bark 手机实时告警中心</span>
          <Chip
            label={enabled ? `已启用 · ${devices.filter((d) => d.enabled).length} 台设备` : '未启用'}
            color={enabled ? 'var(--ok)' : 'var(--text-muted)'}
            bg={enabled ? 'var(--ok-bg)' : 'var(--bg-elevated)'}
          />
        </div>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <strong>开启 Bark 手机推送告警</strong>
        </label>
      </div>

      <div style={{ fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>
        当上游口袋发生欠费接力（1号切 2/3号）、某上游熔断切换，或模型池内所有上游全部不可用时，第一时间向手机发送分级通知，并自动持久化脱敏响应回执。
      </div>

      {!loaded ? <Spinner size={16} /> : null}
      {feedback ? <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert> : null}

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
          <span>同类通知防轰炸冷却（分钟）</span>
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

      {/* 分级告警开关 */}
      <div style={{ ...INSET_BLOCK, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 10 }}>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 'var(--fs-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={notifyOnPocketSwitch} onChange={(e) => setNotifyOnPocketSwitch(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            <strong>口袋欠费切换通知（时效通知）</strong>
            <span style={{ display: 'block', color: 'var(--text-muted)' }}>1 号主力口袋耗尽切 2/3 号口袋时推送（timeSensitive）</span>
          </span>
        </label>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 'var(--fs-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={notifyOnUpstreamFailover} onChange={(e) => setNotifyOnUpstreamFailover(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            <strong>跨上游故障切换通知（时效通知）</strong>
            <span style={{ display: 'block', color: 'var(--text-muted)' }}>单家上游异常、模型池自动改走备用上游时推送</span>
          </span>
        </label>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 'var(--fs-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={notifyOnAllUnavailable} onChange={(e) => setNotifyOnAllUnavailable(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            <strong>池内全部不可用紧急响铃（Critical）</strong>
            <span style={{ display: 'block', color: 'var(--warn)' }}>所有上游与兜底均失败时忽略静音持续响铃（call=1）</span>
          </span>
        </label>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 'var(--fs-secondary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={notifyOnRefillRecovered} onChange={(e) => setNotifyOnRefillRecovered(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            <strong>财务充值归位恢复通知</strong>
            <span style={{ display: 'block', color: 'var(--text-muted)' }}>到点探测通过切回 1 号主力口袋时推送平安回执</span>
          </span>
        </label>
      </div>

      {/* 接收设备列表 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong style={{ fontSize: 'var(--fs-secondary)' }}>接收手机设备（支持直接粘贴 Bark App 复制的完整地址或 Key）</strong>
          <Button size="sm" variant="ghost" onClick={addDeviceRow}>
            <Plus size={13} />添加接收手机
          </Button>
        </div>

        {devices.length === 0 ? (
          <div style={{ ...INSET_BLOCK, fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>
            尚未添加接收设备。点右上角「添加接收手机」，打开 iPhone Bark App 复制推送码粘贴即可。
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

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button
            size="sm"
            disabled={testingKind !== null || saving || devices.length === 0}
            onClick={() => void handleTestPush('pocket_switch')}
          >
            {testingKind === 'pocket_switch' ? <Spinner size={14} /> : <Send size={14} />}
            测试「口袋切换」推送
          </Button>
          <Button
            size="sm"
            disabled={testingKind !== null || saving || devices.length === 0}
            onClick={() => void handleTestPush('all_unavailable')}
          >
            {testingKind === 'all_unavailable' ? <Spinner size={14} /> : <ShieldAlert size={14} />}
            测试「全部不可用」强响铃
          </Button>
        </div>
        <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
          {saving ? '正在保存…' : '保存 Bark 告警设置'}
        </Button>
      </div>

      {deliveries.length > 0 ? (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>
            最近 {deliveries.length} 条 Bark 推送脱敏审计回执（第三方响应持久化证据）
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
