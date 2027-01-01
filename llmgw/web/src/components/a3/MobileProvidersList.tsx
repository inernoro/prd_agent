import { KeyRound, MoreHorizontal, ShieldCheck, Zap } from 'lucide-react';
import type { PlatformItem, PocketGroupItem } from '@/lib/types';
import type { KeyStatus, KeyVerification, VerifyState } from '@/lib/keyLoopTypes';
import { Dot, Tag, fmtCalls } from './kit';
import { keyPrimaryLabel } from './KeyFlow';

const VERIFY_TONE: Record<VerifyState, 'ok' | 'err' | 'warn' | 'off'> = {
  ok: 'ok',
  err: 'err',
  unreadable: 'err',
  missing: 'warn',
  unknown: 'off',
};

export interface MobileProviderRowItem {
  p: PlatformItem;
  letter: string;
  tone: 'a' | 'b';
  host: string;
  keyStatus: KeyStatus;
  keyFingerprint: string | null;
  verify: KeyVerification;
  modelCount: number;
  calls24h: number | null;
}

export function MobileProvidersList({
  rows,
  pocketGroups,
  canWrite,
  busyId,
  activeDetailId,
  onOpenDetail,
  onOpenPockets,
  onOpenTest,
  onOpenReplace,
  onClaim,
  onToggle,
  onOpenMenu,
}: {
  rows: MobileProviderRowItem[];
  pocketGroups: PocketGroupItem[];
  canWrite: boolean;
  busyId: string | null;
  activeDetailId?: string | null;
  onOpenDetail: (platformId: string) => void;
  onOpenPockets: (platformId: string, groupId?: string) => void;
  onOpenTest: (platformId: string) => void;
  onOpenReplace: (platformId: string) => void;
  onClaim: (platform: PlatformItem) => void;
  onToggle: (platform: PlatformItem, enabled: boolean) => void;
  onOpenMenu: (anchor: HTMLElement, platformId: string) => void;
}) {
  return (
    <div className="lg-mobile-only-list" data-a3="providers-mobile-list">
      {rows.length === 0 ? (
        <div className="a3-notice is-neutral" style={{ margin: 0 }}>没有匹配的供应方</div>
      ) : (
        rows.map((row) => {
          const { p } = row;
          const pGroups = p.authority === 'llm_gateway' ? pocketGroups.filter((g) => g.platformId === p.id) : [];
          const primaryLabel = keyPrimaryLabel(row.keyStatus);
          const isOpen = activeDetailId === p.id;
          return (
            <article
              key={p.id}
              className={`lg-mcard${isOpen ? ' is-open' : ''}`}
              data-a3="provider-mobile-card"
              data-id={p.id}
              tabIndex={0}
              aria-label={p.name}
              aria-expanded={isOpen}
              onClick={(e) => {
                // 操作按钮独立响应，按钮之间的空白仍属于整张卡片。
                if (e.target instanceof Element && e.target.closest('button')) return;
                e.currentTarget.focus({ preventScroll: true });
                onOpenDetail(p.id);
              }}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  onOpenDetail(p.id);
                }
              }}
            >
              <div className="lg-mcard-head">
                <span className={`a3-pv is-${row.tone}`}>{row.letter}</span>
                <div className="lg-mcard-title-col">
                  <span className="lg-mcard-title">{p.name}</span>
                  <span className="lg-mcard-sub a3-mono">{row.host} · {row.modelCount} 型号</span>
                </div>
                <span className="a3-st a3-small">
                  <Dot tone={VERIFY_TONE[row.verify.state]} />
                  <span
                    className={
                      row.verify.state === 'ok'
                        ? 'a3-t2'
                        : row.verify.state === 'missing'
                          ? 'a3-warn'
                          : row.verify.state === 'unknown'
                            ? 'a3-t3'
                            : 'a3-err'
                    }
                  >
                    {row.verify.text}
                  </span>
                </span>
              </div>

              <div className="lg-mcard-meta">
                {row.keyStatus === 'unreadable' ? <Tag tone="err">无法解密</Tag>
                  : row.keyStatus === 'missing' ? <Tag tone="warn">未配置</Tag>
                  : <span className="a3-mono">{row.keyFingerprint || '已配置'}</span>}
                {p.authority !== 'llm_gateway' ? <Tag tone="warn">待认领</Tag> : null}
                {!p.enabled ? <span className="a3-t3">已停用</span> : null}
                {row.calls24h && row.calls24h > 0 ? (
                  <span className="a3-num">24h {fmtCalls(row.calls24h)} 次</span>
                ) : null}
              </div>

              {pGroups.length > 0 ? (
                <div className="lg-mpocket-list">
                  {pGroups.map((g) => (
                    <div key={g.id} className="lg-mpocket-list">
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span className="a3-small a3-t2" style={{ fontWeight: 600 }}>
                          {g.name}{g.isDefault ? '（默认）' : ''}
                        </span>
                        {canWrite ? (
                          <button
                            type="button"
                            className="a3-link is-accent a3-small"
                            onClick={() => onOpenPockets(p.id, g.id)}
                          >
                            管理
                          </button>
                        ) : null}
                      </div>
                      {g.pockets.map((slot) => {
                        const toneCls = slot.state === 'exhausted'
                          ? 'is-warn'
                          : slot.state === 'disabled'
                            ? ''
                            : slot.isActiveCurrent
                              ? 'is-ok'
                              : '';
                        const roleText = slot.slot === 1 ? '1 主力' : slot.slot === 2 ? '2 超限' : slot.slot === 3 ? '3 兜底' : `${slot.slot} 备用`;
                        const stateText = slot.state === 'exhausted'
                          ? `耗尽·${slot.refillScheduleText.replace('每日 ', '')}充`
                          : slot.state === 'disabled'
                            ? '停用'
                            : slot.isActiveCurrent
                              ? '当前在用'
                              : '待命';
                        return (
                          <div key={slot.slot} className={`lg-mpocket-row ${toneCls}`}>
                            <span className="lg-mpocket-label">
                              <b>{roleText}</b>
                              {slot.label ? ` · ${slot.label}` : ''}
                              {slot.keyFingerprint ? ` (${slot.keyFingerprint})` : ''}
                            </span>
                            <span className={`lg-mpocket-state ${slot.state === 'exhausted' ? 'a3-warn' : slot.isActiveCurrent ? 'a3-ok' : 'a3-t2'}`}>
                              {stateText}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="lg-mcard-actions">
                {p.authority === 'llm_gateway' && canWrite ? (
                  <button
                    type="button"
                    className="a3-btn is-sm"
                    onClick={() => onOpenPockets(p.id, pGroups[0]?.id ?? 'new')}
                  >
                    {pGroups.length > 0 ? '管理口袋' : '多口袋'}
                  </button>
                ) : null}
                <button type="button" className="a3-btn is-sm" onClick={() => onOpenTest(p.id)}>
                  <Zap className="a3-ic-sm" />测试
                </button>
                {canWrite ? (
                  <>
                    {p.authority === 'llm_gateway' ? (
                      <button type="button" className="a3-btn is-sm" onClick={() => onOpenReplace(p.id)}>
                        <KeyRound className="a3-ic-sm" />{primaryLabel}
                      </button>
                    ) : (
                      <button type="button" className="a3-btn is-sm" disabled={busyId === p.id} onClick={() => onClaim(p)}>
                        <ShieldCheck className="a3-ic-sm" />认领
                      </button>
                    )}
                    <button
                      type="button"
                      className="a3-btn is-ghost is-sm"
                      data-a3="mobile-provider-toggle"
                      disabled={busyId === p.id}
                      onClick={() => onToggle(p, !p.enabled)}
                    >
                      {p.enabled ? '停用' : '启用'}
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="a3-iconbtn is-sm"
                  aria-label="更多操作"
                  data-a3="mobile-provider-more"
                  style={{ marginLeft: 'auto' }}
                  onClick={(e) => onOpenMenu(e.currentTarget, p.id)}
                >
                  <MoreHorizontal className="a3-ic-sm" />
                </button>
              </div>
            </article>
          );
        })
      )}
    </div>
  );
}
