import type { PocketGroupItem, PocketSlotItem } from '@/lib/types';
import type { KeyStatus } from '@/lib/keyLoopTypes';
import { Dot, Tag, fmtWhen } from './kit';

function roleShortLabel(slot: number): string {
  if (slot === 1) return '1主力';
  if (slot === 2) return '2超限';
  if (slot === 3) return '3兜底';
  return `${slot}备用`;
}

function compactRefillText(raw: string): string {
  return (raw || '')
    .replace(/^每日\s*/, '')
    .replace(/^每月\s*/, '')
    .replace(/\s*00:00$/, ' 00:00')
    .trim();
}

function slotDotTone(slot: PocketSlotItem): 'ok' | 'warn' | 'off' {
  if (slot.state === 'exhausted') return 'warn';
  if (slot.state === 'disabled') return 'off';
  return slot.isActiveCurrent ? 'ok' : 'off';
}

function slotStateLabel(slot: PocketSlotItem): string {
  if (slot.state === 'exhausted') {
    const t = compactRefillText(slot.refillScheduleText).replace(/\s+00:00$/, '');
    return t ? `耗尽 · ${t}充` : '耗尽';
  }
  if (slot.state === 'disabled') return '停用';
  return slot.isActiveCurrent ? '在用' : '待命';
}

export function resolvePrimaryPocketSummary(groups: PocketGroupItem[]) {
  if (groups.length === 0) return null;
  const primary = groups.find((g) => g.isDefault) ?? groups[0];
  const pockets = primary.pockets ?? [];
  const groupDisabled = primary.enabled === false;
  const allDisabled = groupDisabled || (pockets.length > 0 && pockets.every((s) => s.state === 'disabled'));
  const allExhausted = !groupDisabled && Boolean(primary.allExhausted);
  // 严格沿用后端给出的组启停状态、allExhausted 与槽位 isActiveCurrent（含已到充值时间可试探的槽位），
  // 不自行回落挑选未激活槽位，避免已停用组被误标为当前在用。
  const activeSlot = groupDisabled || primary.allExhausted
    ? null
    : (pockets.find((s) => s.isActiveCurrent && s.state !== 'disabled')
      ?? (primary.activePocketSlot != null
        ? pockets.find((s) => s.slot === primary.activePocketSlot && s.state !== 'disabled') ?? null
        : null));
  const exhaustedSlot = pockets.find((s) => s.state === 'exhausted' && s.slot !== activeSlot?.slot) ?? null;
  return {
    primary,
    activeSlot,
    exhaustedSlot,
    totalPockets: pockets.length,
    groupDisabled,
    allExhausted,
    allDisabled,
  };
}

export function ProviderKeyCell({
  groups,
  keyStatus,
  keyFingerprint,
  keyRecordedAt,
}: {
  groups: PocketGroupItem[];
  keyStatus: KeyStatus;
  keyFingerprint: string | null;
  keyRecordedAt: string | null;
}) {
  const summary = resolvePrimaryPocketSummary(groups);
  if (summary) {
    const { activeSlot, exhaustedSlot, totalPockets, groupDisabled, allExhausted, allDisabled } = summary;
    // 当前生效槽位缺少指纹时不得回落显示平台单密钥指纹，避免把平台密钥误标为当前在用口袋。
    const fpText = activeSlot?.keyFingerprint || (activeSlot ? `${activeSlot.slot}号已配置` : '多口袋已配置');
    const refillCompact = exhaustedSlot ? compactRefillText(exhaustedSlot.refillScheduleText) : '';
    return (
      <div className="a3-vcell">
        {activeSlot ? (
          <span className="a3-key-inline">
            <span className="a3-mono-main" data-a3="fingerprint">{fpText}</span>
            <span className="a3-t3 a3-small">· {activeSlot.slot}号在用</span>
          </span>
        ) : groupDisabled ? (
          <Tag>轮换组已停用</Tag>
        ) : allExhausted ? (
          <Tag tone="err">无可用口袋</Tag>
        ) : allDisabled ? (
          <Tag>全部停用</Tag>
        ) : (
          <Tag tone="warn">无在用口袋</Tag>
        )}
        {groupDisabled ? (
          <small>当前轮换组已停用 · 未启用多口袋接力</small>
        ) : allExhausted ? (
          <small className="a3-err">全部口袋耗尽 · 池已自动切他处</small>
        ) : allDisabled ? (
          <small>全部口袋已停用 · 当前无接力密钥</small>
        ) : !activeSlot ? (
          <small className="a3-warn">当前无可用口袋 · 请检查轮换组</small>
        ) : activeSlot.state === 'exhausted' ? (
          <small className="a3-warn">{activeSlot.slot}号已到充值时间 · 待探测归位</small>
        ) : exhaustedSlot ? (
          <small className="a3-warn">
            {exhaustedSlot.slot}号耗尽{refillCompact ? ` · ${refillCompact} 自动充` : ''}
          </small>
        ) : (
          <small>{totalPockets} 个口袋就绪 · 按序接力</small>
        )}
      </div>
    );
  }

  if (keyStatus === 'unreadable') return <Tag tone="err">无法解密</Tag>;
  if (keyStatus === 'missing') return <Tag tone="warn">未配置</Tag>;
  if (keyFingerprint) {
    return (
      <div className="a3-vcell">
        <span className="a3-mono-main" data-a3="fingerprint">{keyFingerprint}</span>
        <small>{keyRecordedAt ? `${fmtWhen(keyRecordedAt)} 录入` : '单密钥已配置'}</small>
      </div>
    );
  }
  return (
    <div className="a3-vcell">
      <span className="a3-t2">已配置</span>
      {keyRecordedAt ? <small>{fmtWhen(keyRecordedAt)} 录入</small> : null}
    </div>
  );
}

export function ProviderPocketSubrailRows({
  groups,
  canWrite,
  onOpenManage,
}: {
  groups: PocketGroupItem[];
  canWrite: boolean;
  onOpenManage: (groupId?: string | 'new') => void;
}) {
  if (groups.length === 0) return null;

  return (
    <>
      {groups.map((g, idx) => {
        const isLast = idx === groups.length - 1;
        const colCount = Math.min(4, Math.max(2, g.pockets.length));
        return (
          <tr
            key={g.id}
            className={`a3-pocket-subrail-row${isLast ? ' is-last' : ''}`}
            data-a3="pocket-group-subrail"
          >
            <td colSpan={7}>
              <div className="a3-subrail">
                <div className="a3-subrail-meta">
                  <button
                    type="button"
                    className="a3-subrail-name"
                    onClick={() => onOpenManage(g.id)}
                  >
                    {g.name}
                  </button>
                  <span className={g.allExhausted ? 'a3-err' : undefined}>
                    {g.allExhausted
                      ? '组内全耗尽 · 池已自动切他处'
                      : `${g.isDefault ? '默认组 · ' : ''}按序 1→${g.pockets.length} 接力`}
                  </span>
                </div>

                <div
                  className="a3-subrail-slots"
                  style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
                >
                  {g.pockets.map((slot) => {
                    const isWarn = slot.state === 'exhausted';
                    const isActive = slot.isActiveCurrent && slot.state !== 'exhausted' && slot.state !== 'disabled';
                    const isIdle = !isWarn && !isActive;
                    const subParts = [slot.label, slot.keyFingerprint].filter(Boolean).join(' · ');
                    return (
                      <button
                        key={slot.slot}
                        type="button"
                        className={`a3-subrail-slot${isWarn ? ' is-warn' : isActive ? ' is-active' : isIdle ? ' is-idle' : ''}`}
                        onClick={() => onOpenManage(g.id)}
                      >
                        <span className="a3-subrail-slot-top">
                          <Dot tone={slotDotTone(slot)} />
                          <span className="a3-subrail-role">{roleShortLabel(slot.slot)}</span>
                          {' '}
                          <span className="a3-subrail-state">{slotStateLabel(slot)}</span>
                        </span>
                        <span className="a3-subrail-slot-sub">{subParts || '未配置密钥'}</span>
                      </button>
                    );
                  })}
                </div>

                {canWrite ? (
                  <div className="a3-subrail-ops">
                    <button
                      type="button"
                      className="a3-link a3-small"
                      data-a3="open-pocket-drawer"
                      onClick={() => onOpenManage(g.id)}
                    >
                      管理
                    </button>
                    {isLast ? (
                      <button
                        type="button"
                        className="a3-link is-accent a3-small"
                        onClick={() => onOpenManage('new')}
                      >
                        + 隔离组
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </td>
          </tr>
        );
      })}
    </>
  );
}
