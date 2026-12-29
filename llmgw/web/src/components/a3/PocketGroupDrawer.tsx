import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { BellRing, CheckCircle2, KeyRound, Layers, Loader2, Plus, RefreshCw, ShieldCheck, Trash2, Zap } from 'lucide-react';
import {
  checkApiKey,
  createPocketGroup,
  deletePocketGroup,
  recoverPocketSlot,
  updatePocketGroup,
} from '@/lib/api';
import type {
  BarkAlertSettings,
  PlatformItem,
  PocketGroupItem,
  UpsertPocketSlotInput,
} from '@/lib/types';
import { Drawer, Sec, Tag } from './kit';

export function BarkHeaderLink({ summary }: { summary: BarkAlertSettings | null }) {
  const activeCount = summary?.enabled ? summary.devices.filter((d) => d.enabled).length : 0;
  return (
    <Link className="a3-btn is-ghost" to="/gateway-settings#bark-alerts" data-a3="open-bark-alerts">
      <BellRing className="a3-ic-sm" />
      {summary?.enabled ? `Bark 告警（${activeCount} 台）` : 'Bark 告警'}
    </Link>
  );
}

export function PocketGroupDrawerSection({
  groups,
  canWrite,
  onOpenManage,
}: {
  groups: PocketGroupItem[];
  canWrite: boolean;
  onOpenManage: (groupId?: string | 'new') => void;
}) {
  return (
    <Sec
      title="多口袋防超限轮换（按序 1主力 → 2~6备用接力）"
      action={canWrite ? (
        <button
          type="button"
          className="a3-link is-accent a3-small"
          onClick={() => onOpenManage()}
        >
          <Layers className="a3-ic-sm" />打开口袋组工作台
        </button>
      ) : null}
    >
      <PocketGroupSummaryBar groups={groups} canWrite={canWrite} onOpenManage={onOpenManage} />
    </Sec>
  );
}

export const MAX_POCKETS = 6;
const ALL_SLOT_NUMS = [1, 2, 3, 4, 5, 6] as const;
const MONTHLY_DAY_OPTIONS = Array.from({ length: 28 }, (_, i) => i + 1);

export const REFILL_SCHEDULE_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'daily:10:00,18:00', label: '每日 10:00 与 18:00 自动刷新（财务双班充值）' },
  { value: 'daily:10:00', label: '每日 10:00 自动刷新' },
  { value: 'daily:09:30', label: '每日 09:30 自动刷新' },
  { value: 'weekly:1,4:10:00', label: '每周一、周四 10:00 自动刷新' },
  { value: 'weekly:1:10:00', label: '每周一 10:00 自动刷新' },
  { value: 'monthly', label: '每月指定日期 00:00 自动刷新（月度额度重置）' },
  { value: 'interval:6h', label: '耗尽后每 6 小时自动探测归位' },
  { value: 'manual', label: '仅手动点击「财务已充值」恢复' },
];

function parseMonthlyDay(schedule: string): number | null {
  const m = /^monthly:(\d{1,2})(?::(\d{1,2}:\d{2}))?$/i.exec((schedule || '').trim());
  if (!m) return null;
  const dom = Number(m[1]);
  if (!Number.isFinite(dom)) return null;
  return Math.max(1, Math.min(28, Math.trunc(dom)));
}

type SlotDraft = {
  slot: number;
  label: string;
  apiKey: string;
  clearKey: boolean;
  refillSchedule: string;
  enabled: boolean;
  checking: boolean;
  checkNote: string | null;
  checkOk: boolean | null;
  recovering: boolean;
};

function getRoleMeta(slot: number): { title: string; desc: string; defaultLabel: string } {
  if (slot === 1) {
    return {
      title: '1号主力口袋',
      desc: '平时 100% 流量固定走此口袋（保护上游 Prompt Cache 命中率与单卡财务对账，不乱轮询）',
      defaultLabel: '主力结算卡',
    };
  }
  if (slot === 2) {
    return {
      title: '2号超限口袋',
      desc: '仅当 1 号主力口袋报余额或额度不足（402/429 欠费）时，当次请求毫秒级无感切入；1 号到点充值后自动归位',
      defaultLabel: '超限接力卡',
    };
  }
  if (slot === 3) {
    return {
      title: '3号兜底口袋',
      desc: '1、2 号口袋均在等待充值时顶上应急；遇上游 5xx 全网宕机绝不在备用口袋浪费重试，直接由模型池切异构上游',
      defaultLabel: '应急兜底卡',
    };
  }
  return {
    title: `${slot}号备用口袋`,
    desc: `前 ${slot - 1} 个口袋均在等待充值时按顺位接力顶上；到点刷新后自动归位更靠前的口袋`,
    defaultLabel: `备用卡 ${slot}`,
  };
}

function makeEmptySlots(existing?: PocketGroupItem | null): Record<number, SlotDraft> {
  const bySlot = new Map((existing?.pockets ?? []).map((p) => [p.slot, p]));
  const map: Record<number, SlotDraft> = {};
  for (const slot of ALL_SLOT_NUMS) {
    const found = bySlot.get(slot);
    const meta = getRoleMeta(slot);
    map[slot] = {
      slot,
      label: found?.label || meta.defaultLabel,
      apiKey: '',
      clearKey: false,
      refillSchedule: found?.refillSchedule || 'daily:10:00,18:00',
      enabled: found ? found.state !== 'disabled' : true,
      checking: false,
      checkNote: null,
      checkOk: null,
      recovering: false,
    };
  }
  return map;
}

export function PocketGroupSummaryBar({
  groups,
  canWrite,
  onOpenManage,
}: {
  groups: PocketGroupItem[];
  canWrite: boolean;
  onOpenManage: (groupId?: string | 'new') => void;
}) {
  if (groups.length === 0) {
    if (!canWrite) return null;
    return (
      <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="a3-link is-accent a3-small"
          data-a3="open-pocket-drawer"
          onClick={(e) => {
            e.stopPropagation();
            onOpenManage('new');
          }}
        >
          + 配置多口袋防超限轮换（按序 1主力 → 2~6备用）
        </button>
      </div>
    );
  }

  return (
    <div
      style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}
      onClick={(e) => e.stopPropagation()}
    >
      {groups.map((g) => (
        <div
          key={g.id}
          data-a3="pocket-group-chip-row"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            fontSize: 'var(--fs-secondary)',
          }}
        >
          <button
            type="button"
            className="a3-link is-accent"
            style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600 }}
            onClick={() => onOpenManage(g.id)}
          >
            {g.name}
          </button>
          {g.isDefault ? <Tag tone="ok">默认组</Tag> : null}
          {g.pockets.map((slot) => {
            const tone = slot.state === 'exhausted'
              ? 'warn'
              : slot.state === 'disabled'
                ? undefined
                : slot.isActiveCurrent
                  ? 'ok'
                  : undefined;
            const roleShort = slot.slot === 1
              ? '1主力'
              : slot.slot === 2
                ? '2超限'
                : slot.slot === 3
                  ? '3兜底'
                  : `${slot.slot}备用`;
            const stateShort = slot.state === 'exhausted'
              ? `耗尽·${slot.refillScheduleText.replace('每日 ', '')}充`
              : slot.state === 'disabled'
                ? '停用'
                : slot.isActiveCurrent
                  ? '在用'
                  : '待命';
            return (
              <Tag key={slot.slot} tone={tone}>
                {roleShort} {stateShort}{slot.label ? ` · ${slot.label}` : ''}{slot.keyFingerprint ? ` ${slot.keyFingerprint}` : ''}
              </Tag>
            );
          })}
          {g.allExhausted ? <Tag tone="err">组内全耗尽·池自动切他处</Tag> : null}
        </div>
      ))}
      {canWrite ? (
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            className="a3-link a3-small"
            data-a3="open-pocket-drawer"
            onClick={() => onOpenManage(groups[0]?.id)}
          >
            管理口袋组 ({groups.length})
          </button>
          <button
            type="button"
            className="a3-link is-accent a3-small"
            onClick={() => onOpenManage('new')}
          >
            + 新建隔离口袋组
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function PocketGroupDrawer({
  provider,
  groups,
  initialGroupId,
  canWrite,
  onClose,
  onChanged,
}: {
  provider: PlatformItem;
  groups: PocketGroupItem[];
  initialGroupId?: string | null;
  canWrite: boolean;
  onClose: () => void;
  onChanged: (toastText?: string) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>(() => {
    if (initialGroupId === 'new') return 'new';
    if (initialGroupId && groups.some((g) => g.id === initialGroupId)) return initialGroupId;
    return groups[0]?.id ?? 'new';
  });

  const currentGroup = useMemo(
    () => (selectedId === 'new' ? null : groups.find((g) => g.id === selectedId) ?? null),
    [groups, selectedId],
  );

  const [name, setName] = useState('');
  const [isDefault, setIsDefault] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [remark, setRemark] = useState('');
  const [inheritSlot1, setInheritSlot1] = useState(false);
  const [slots, setSlots] = useState<Record<number, SlotDraft>>(() => makeEmptySlots(null));
  const [visibleCount, setVisibleCount] = useState<number>(3);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (currentGroup) {
      setName(currentGroup.name);
      setIsDefault(currentGroup.isDefault);
      setEnabled(currentGroup.enabled);
      setRemark(currentGroup.remark || '');
      setInheritSlot1(false);
      setSlots(makeEmptySlots(currentGroup));
      const highestSlot = currentGroup.pockets.reduce((acc, p) => Math.max(acc, p.slot), 3);
      setVisibleCount(Math.min(MAX_POCKETS, Math.max(3, highestSlot)));
    } else {
      setName(groups.length === 0 ? '主力默认口袋组' : `独立结算口袋组 ${groups.length + 1}`);
      setIsDefault(groups.length === 0);
      setEnabled(true);
      setRemark('');
      setInheritSlot1(groups.length === 0 && provider.hasKey);
      setSlots(makeEmptySlots(null));
      setVisibleCount(3);
    }
    setFeedback(null);
  }, [currentGroup, groups.length, provider.hasKey]);

  function patchSlot(slot: number, patch: Partial<SlotDraft>) {
    setSlots((prev) => ({ ...prev, [slot]: { ...prev[slot], ...patch } }));
  }

  async function verifyCandidateKey(slot: number) {
    const candidate = slots[slot].apiKey.trim();
    if (!candidate) {
      patchSlot(slot, { checkOk: false, checkNote: '请先在输入框粘贴新密钥再点验证' });
      return;
    }
    patchSlot(slot, { checking: true, checkNote: null, checkOk: null });
    const res = await checkApiKey('platform', provider.id, { apiKey: candidate });
    if (!res.success || !res.data) {
      patchSlot(slot, {
        checking: false,
        checkOk: false,
        checkNote: res.error?.message || '上游验证请求未成功',
      });
      return;
    }
    const authStep = res.data.steps.find((s) => s.id === 'auth') ?? res.data.steps[0];
    patchSlot(slot, {
      checking: false,
      checkOk: res.data.passed,
      checkNote: res.data.passed
        ? `连通与鉴权通过（指纹 ${res.data.candidateFingerprint}）`
        : `${authStep?.result || '验证未通过'}${authStep?.reason ? `：${authStep.reason}` : ''}`,
    });
  }

  async function handleRecoverNow(slot: number) {
    if (!currentGroup) return;
    patchSlot(slot, { recovering: true });
    setFeedback(null);
    const res = await recoverPocketSlot(currentGroup.id, slot);
    patchSlot(slot, { recovering: false });
    if (!res.success || !res.data) {
      setFeedback({ tone: 'err', text: res.error?.message || '探测归位请求失败' });
      return;
    }
    setFeedback({
      tone: res.data.recovered ? 'ok' : 'err',
      text: res.data.message + (res.data.reason && !res.data.recovered ? `（${res.data.reason}）` : ''),
    });
    onChanged(res.data.recovered ? res.data.message : undefined);
  }

  async function handleSave() {
    if (!canWrite || saving) return;
    setSaving(true);
    setFeedback(null);

    const activeSlotNums = ALL_SLOT_NUMS.slice(0, visibleCount);
    const pocketInputs: UpsertPocketSlotInput[] = activeSlotNums.map((slotNum) => {
      const s = slots[slotNum];
      return {
        slot: slotNum,
        label: s.label.trim() || undefined,
        apiKey: s.apiKey.trim() || undefined,
        clearKey: s.clearKey,
        refillSchedule: s.refillSchedule,
        timezoneOffsetMinutes: 480,
        enabled: s.enabled,
      };
    });

    const payload = {
      platformId: provider.id,
      name: name.trim(),
      isDefault,
      enabled,
      remark: remark.trim() || undefined,
      inheritPlatformKeyForSlot1: !currentGroup && inheritSlot1,
      pockets: pocketInputs,
    };

    const res = currentGroup
      ? await updatePocketGroup(currentGroup.id, payload)
      : await createPocketGroup(payload);

    setSaving(false);
    if (!res.success || !res.data) {
      setFeedback({ tone: 'err', text: res.error?.message || '保存额度口袋组失败' });
      return;
    }
    setSelectedId(res.data.id);
    setFeedback({ tone: 'ok', text: `已保存「${res.data.name}」，配置已即时对网关生效。` });
    onChanged(`已保存「${provider.name} · ${res.data.name}」`);
  }

  async function handleDelete() {
    if (!currentGroup || !canWrite || deleting) return;
    setDeleting(true);
    setFeedback(null);
    const res = await deletePocketGroup(currentGroup.id);
    setDeleting(false);
    if (!res.success) {
      setFeedback({ tone: 'err', text: res.error?.message || '删除口袋组失败' });
      return;
    }
    const nextGroup = groups.find((g) => g.id !== currentGroup.id);
    setSelectedId(nextGroup?.id ?? 'new');
    onChanged(`已删除口袋组「${currentGroup.name}」`);
  }

  return (
    <Drawer
      title={`${provider.name} · 多额度口袋组`}
      badge={<Tag tone="ok">按序 1~{MAX_POCKETS} 口袋接力</Tag>}
      onClose={onClose}
      testid="pocket-group-drawer"
      wide
      footer={(
        <>
          {currentGroup && canWrite ? (
            <button
              type="button"
              className="a3-btn is-ghost is-danger"
              disabled={deleting || saving}
              onClick={() => void handleDelete()}
            >
              <Trash2 className="a3-ic-sm" />
              {deleting ? '正在删除…' : '删除此口袋组'}
            </button>
          ) : null}
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={saving} onClick={onClose}>
            关闭
          </button>
          {canWrite ? (
            <button
              type="button"
              className="a3-btn is-primary"
              data-a3="save-pocket-group"
              disabled={saving || !name.trim()}
              onClick={() => void handleSave()}
            >
              {saving ? <Loader2 className="a3-ic-sm a3-kf-spin" /> : <ShieldCheck className="a3-ic-sm" />}
              {saving ? '正在保存…' : currentGroup ? '保存口袋组变更' : '创建口袋组'}
            </button>
          ) : null}
        </>
      )}
    >
      <Sec
        title="切换或新建口袋组（支持按业务分卡结算）"
        action={canWrite ? (
          <button
            type="button"
            className="a3-link is-accent a3-small"
            onClick={() => setSelectedId('new')}
          >
            <Plus className="a3-ic-sm" />新建口袋组
          </button>
        ) : null}
      >
        <div className="a3-chips" style={{ marginBottom: 10 }}>
          {groups.map((g) => (
            <button
              key={g.id}
              type="button"
              className="a3-chip"
              aria-pressed={selectedId === g.id}
              onClick={() => setSelectedId(g.id)}
            >
              {g.name}{g.isDefault ? '（默认）' : ''} · {g.pockets.length} 口袋
            </button>
          ))}
          {selectedId === 'new' ? (
            <button type="button" className="a3-chip" aria-pressed>
              + 新建口袋组
            </button>
          ) : null}
        </div>

        {feedback ? (
          <div className={`a3-notice ${feedback.tone === 'err' ? 'is-err' : 'is-neutral'}`} role="status" style={{ margin: '0 0 12px' }}>
            <span className="a3-grow">{feedback.text}</span>
          </div>
        ) : null}

        <div className="a3-form">
          <label className="a3-field">
            <span>口袋组名称</span>
            <input
              className="a3-input"
              aria-label="口袋组名称"
              value={name}
              disabled={!canWrite || saving}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：主力对话口袋组 / 生图高消耗隔离组"
            />
          </label>
          <label className="a3-field">
            <span>财务备注（可选）</span>
            <input
              className="a3-input"
              aria-label="口袋组备注"
              value={remark}
              disabled={!canWrite || saving}
              onChange={(e) => setRemark(e.target.value)}
              placeholder="例如：绑定招行企业卡 8821"
            />
          </label>
          <div className="a3-field is-full" style={{ display: 'flex', gap: 18, flexWrap: 'wrap', flexDirection: 'row', alignItems: 'center' }}>
            <label className="a3-models-checkline">
              <input
                type="checkbox"
                checked={isDefault}
                disabled={!canWrite || saving}
                onChange={(e) => setIsDefault(e.target.checked)}
              />
              设为该上游默认口袋组（未单独指定口袋组的模型自动走本组）
            </label>
            <label className="a3-models-checkline">
              <input
                type="checkbox"
                checked={enabled}
                disabled={!canWrite || saving}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              启用本口袋组
            </label>
          </div>
        </div>
        {currentGroup && currentGroup.boundModelCount > 0 ? (
          <p className="a3-hint" style={{ marginTop: 8 }}>
            当前已有 {currentGroup.boundModelCount} 个型号走此口袋组：{currentGroup.boundModelNames.join('、')}
          </p>
        ) : null}
      </Sec>

      {ALL_SLOT_NUMS.slice(0, visibleCount).map((slotNum) => {
        const meta = getRoleMeta(slotNum);
        const draft = slots[slotNum];
        const savedSlot = currentGroup?.pockets.find((p) => p.slot === slotNum) ?? null;
        const monthlyDay = parseMonthlyDay(draft.refillSchedule);
        const isPreset = REFILL_SCHEDULE_PRESETS.some((p) => p.value === draft.refillSchedule);
        const selectValue = monthlyDay !== null
          ? 'monthly'
          : isPreset
            ? draft.refillSchedule
            : draft.refillSchedule;
        return (
          <Sec
            key={slotNum}
            title={meta.title}
            action={savedSlot ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                {savedSlot.state === 'exhausted' ? (
                  <Tag tone="warn">余额耗尽 · 等待充值</Tag>
                ) : savedSlot.state === 'disabled' ? (
                  <Tag>已停用</Tag>
                ) : savedSlot.isActiveCurrent ? (
                  <Tag tone="ok">当前承载流量</Tag>
                ) : (
                  <Tag>热备待命</Tag>
                )}
                {savedSlot.keyFingerprint ? (
                  <span className="a3-mono a3-t2" style={{ fontSize: 'var(--fs-secondary)' }}>{savedSlot.keyFingerprint}</span>
                ) : null}
              </span>
            ) : (
              <span className="a3-t3 a3-small">{slotNum === 1 ? '必填主力卡' : '选填备用口袋'}</span>
            )}
          >
            <p className="a3-hint" style={{ marginTop: 0, marginBottom: 10 }}>{meta.desc}</p>

            {savedSlot?.state === 'exhausted' ? (
              <div className="a3-notice pg-exhausted-notice" style={{ margin: '0 0 10px' }}>
                <span className="a3-grow">
                  此口袋因上游返回余额/额度不足（{savedSlot.lastErrorCode || 'QUOTA_EXCEEDED'}）暂歇；
                  计划按「{savedSlot.refillScheduleText}」自动探测归位。
                </span>
                {canWrite ? (
                  <button
                    type="button"
                    className="a3-btn is-sm is-primary"
                    disabled={draft.recovering}
                    onClick={() => void handleRecoverNow(slotNum)}
                  >
                    {draft.recovering ? <Loader2 className="a3-ic-sm a3-kf-spin" /> : <RefreshCw className="a3-ic-sm" />}
                    财务已提前充值，立即探测归位
                  </button>
                ) : null}
              </div>
            ) : null}

            {!currentGroup && slotNum === 1 && provider.hasKey ? (
              <label className="a3-models-checkline" style={{ marginBottom: 8 }}>
                <input
                  type="checkbox"
                  checked={inheritSlot1 && !draft.apiKey.trim()}
                  disabled={!canWrite || saving}
                  onChange={(e) => setInheritSlot1(e.target.checked)}
                />
                直接沿用该供应方当前已保存的密钥作为 1 号主力口袋（{provider.keyFingerprint || '已保存密文'}），免重新粘贴
              </label>
            ) : null}

            <div className="a3-form">
              <label className="a3-field">
                <span>口袋标签</span>
                <input
                  className="a3-input"
                  value={draft.label}
                  disabled={!canWrite || saving}
                  onChange={(e) => patchSlot(slotNum, { label: e.target.value })}
                  placeholder={meta.defaultLabel}
                />
              </label>
              <label className="a3-field">
                <span>财务自动充值刷新时间 (UTC+8)</span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <select
                    className="a3-input"
                    style={{ flex: '1 1 auto' }}
                    aria-label={`${meta.title} 财务自动充值刷新时间`}
                    value={selectValue}
                    disabled={!canWrite || saving}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === 'monthly') {
                        patchSlot(slotNum, { refillSchedule: `monthly:${monthlyDay ?? 1}:00:00` });
                      } else {
                        patchSlot(slotNum, { refillSchedule: v });
                      }
                    }}
                  >
                    {REFILL_SCHEDULE_PRESETS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                    {monthlyDay === null && !isPreset && draft.refillSchedule ? (
                      <option value={draft.refillSchedule}>自定义：{draft.refillSchedule}</option>
                    ) : null}
                  </select>
                  {monthlyDay !== null ? (
                    <select
                      className="a3-input"
                      style={{ width: 120, flex: '0 0 auto' }}
                      aria-label={`${meta.title} 每月刷新日`}
                      value={monthlyDay}
                      disabled={!canWrite || saving}
                      onChange={(e) => patchSlot(slotNum, { refillSchedule: `monthly:${e.target.value}:00:00` })}
                    >
                      {MONTHLY_DAY_OPTIONS.map((d) => (
                        <option key={d} value={d}>每月 {d} 日</option>
                      ))}
                    </select>
                  ) : null}
                </div>
              </label>

              <div className="a3-field is-full">
                <span>
                  {savedSlot?.hasKey
                    ? `替换密钥（当前已存 ${savedSlot.keyFingerprint || '密文'}，留空保持不变）`
                    : '填入通讯密钥'}
                </span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    className="a3-input a3-mono-main"
                    style={{ flex: '1 1 260px' }}
                    type="password"
                    autoComplete="new-password"
                    aria-label={`${meta.title} 通讯密钥`}
                    value={draft.apiKey}
                    disabled={!canWrite || saving || draft.clearKey}
                    onChange={(e) => patchSlot(slotNum, { apiKey: e.target.value, checkNote: null, checkOk: null })}
                    placeholder={savedSlot?.hasKey ? '留空保留当前口袋密钥，粘贴新密钥即覆盖' : 'sk-...'}
                  />
                  {canWrite ? (
                    <button
                      type="button"
                      className="a3-btn is-sm"
                      disabled={draft.checking || !draft.apiKey.trim()}
                      onClick={() => void verifyCandidateKey(slotNum)}
                    >
                      {draft.checking ? <Loader2 className="a3-ic-sm a3-kf-spin" /> : <Zap className="a3-ic-sm" />}
                      验证密钥
                    </button>
                  ) : null}
                  {savedSlot?.hasKey && slotNum > 1 && canWrite ? (
                    <label className="a3-models-checkline">
                      <input
                        type="checkbox"
                        checked={draft.clearKey}
                        onChange={(e) => patchSlot(slotNum, { clearKey: e.target.checked, apiKey: '' })}
                      />
                      移除此备用口袋
                    </label>
                  ) : null}
                </div>
                {draft.checkNote ? (
                  <span
                    style={{
                      marginTop: 4,
                      fontSize: 'var(--fs-secondary)',
                      color: draft.checkOk ? 'var(--ok)' : 'var(--err)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    {draft.checkOk ? <CheckCircle2 className="a3-ic-sm" /> : <KeyRound className="a3-ic-sm" />}
                    {draft.checkNote}
                  </span>
                ) : null}
              </div>
            </div>
          </Sec>
        );
      })}
      {canWrite && visibleCount < MAX_POCKETS ? (
        <div style={{ marginTop: 12 }}>
          <button
            type="button"
            className="a3-btn is-ghost"
            data-a3="add-pocket-slot"
            onClick={() => setVisibleCount((c) => Math.min(MAX_POCKETS, c + 1))}
          >
            <Plus className="a3-ic-sm" />
            添加第 {visibleCount + 1} 号备用口袋（最多 {MAX_POCKETS} 个）
          </button>
        </div>
      ) : null}
    </Drawer>
  );
}
