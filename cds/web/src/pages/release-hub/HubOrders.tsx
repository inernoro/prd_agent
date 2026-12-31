/**
 * 发布单视图：左边是发布单（进行中 / 待审批 / 计划 / 已结束），右边是选中那张的分波、审批、实时输出和经过。
 * 顶部一行环境小卡，回答「现在各处跑哪版」，点进去还是环境详情。
 */
import { useEffect, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Led } from '@/pages/release-center/shared';
import { actorName, healthTone, relTime, versionName, type HubData, type HubOrder } from './hubModel';
import { OrderChip, OrderDetail, PANEL, TriggerMark, type OrderActions } from './HubParts';

type Tab = 'active' | 'approval' | 'scheduled' | 'ended';
const TAB_OF = (o: HubOrder): Tab => (o.status === 'scheduled' ? 'scheduled' : ['success', 'failed', 'partial', 'cancelled'].includes(o.status) ? 'ended' : 'active');
const pendingApproval = (o: HubOrder) => o.waves.some((w) => w.items.some((i) => i.approval && !i.approval.approvedAt && !i.approval.rejectedAt && ['queued', 'awaiting-approval'].includes(i.state)));

export function HubOrders({ data, actions, busy, focusOrderId, onOpenEnv }: {
  data: HubData; actions: OrderActions; busy: boolean; focusOrderId?: string; onOpenEnv: (id: string) => void;
}): JSX.Element {
  /* 一进来停在有内容的那一组：在发的最要紧，其次等审批、计划，都没有就看已结束 */
  const [tab, setTab] = useState<Tab>(() => (data.orders.some((o) => TAB_OF(o) === 'active') ? 'active' : data.orders.some(pendingApproval) ? 'approval' : data.orders.some((o) => TAB_OF(o) === 'scheduled') ? 'scheduled' : data.orders.length ? 'ended' : 'active'));
  const [selected, setSelected] = useState<string | undefined>(focusOrderId);
  const [envId, setEnvId] = useState<string>();
  const [mobileDetail, setMobileDetail] = useState(false);
  useEffect(() => {
    if (!focusOrderId) return;
    const o = data.orders.find((x) => x.id === focusOrderId);
    setSelected(focusOrderId); setEnvId(undefined); setMobileDetail(true);
    if (o) setTab(pendingApproval(o) && TAB_OF(o) === 'active' ? 'approval' : TAB_OF(o));
  }, [focusOrderId]); // eslint-disable-line react-hooks/exhaustive-deps
  const lists: Record<Tab, HubOrder[]> = {
    active: data.orders.filter((o) => TAB_OF(o) === 'active'),
    approval: data.orders.filter(pendingApproval),
    scheduled: data.orders.filter((o) => TAB_OF(o) === 'scheduled'),
    ended: data.orders.filter((o) => TAB_OF(o) === 'ended'),
  };
  const list = lists[tab];
  const order = data.orders.find((o) => o.id === selected) ?? list[0];
  const now = Date.parse(data.now);
  const tabs: Array<[Tab, string]> = [['active', '进行中'], ['approval', '待审批'], ['scheduled', '计划'], ['ended', '已结束']];

  return (
    <div className="flex min-w-0 flex-col gap-3" data-hub-view="orders">
      <ul className="flex min-w-0 gap-1.5 overflow-x-auto p-0.5" aria-label="环境现在跑哪版">
        {data.environments.map((e) => (
          <li key={e.id} className="shrink-0">
            <button type="button" onClick={() => onOpenEnv(e.id)} data-env-pill={e.id}
              className="flex min-h-9 items-center gap-1.5 rounded-lg border border-[hsl(var(--hairline))] px-2.5 text-xs outline-none hover:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.25rem]">
              <Led tone={healthTone(e.health.status)} /><span className="font-medium">{e.short}</span>
              <span className="text-muted-foreground">{versionName(data, e.commit)}</span>
              {e.activity && e.activity.state !== 'scheduled' ? <span className="text-warn">→ {versionName(data, e.activity.commit)}</span> : null}
            </button>
          </li>
        ))}
      </ul>

      <div className="grid min-w-0 gap-3 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <section aria-label="发布单" className={`${PANEL} flex min-w-0 flex-col overflow-hidden ${mobileDetail ? 'max-lg:hidden' : ''}`}>
          <div className="flex shrink-0 gap-0.5 border-b border-[hsl(var(--hairline))] p-1" role="tablist" aria-label="发布单分组">
            {tabs.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} data-tab={id} onClick={() => { setTab(id); setSelected(lists[id][0]?.id); }}
                className={`min-h-8 flex-1 rounded-[0.3rem] px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.25rem] ${tab === id ? 'bg-[hsl(var(--surface-sunken))] text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
                {label}{lists[id].length ? <span className={`ml-1 cds-ident ${id === 'approval' ? 'text-warn' : ''}`}>{lists[id].length}</span> : null}
              </button>
            ))}
          </div>
          <ul className="flex min-h-0 flex-col divide-y divide-[hsl(var(--hairline)/0.6)] overflow-y-auto" role="tabpanel" data-order-count={list.length}>
            {list.map((o) => {
              const items = o.waves.flatMap((w) => w.items);
              const done = items.filter((i) => i.state === 'success').length;
              return (
                <li key={o.id}>
                  <button type="button" data-order-row={o.id} aria-current={order?.id === o.id ? 'true' : undefined} onClick={() => { setSelected(o.id); setEnvId(undefined); setMobileDetail(true); }}
                    className={`flex w-full min-w-0 flex-col gap-1 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 ${order?.id === o.id ? 'bg-primary/5' : 'hover:bg-[hsl(var(--surface-sunken))]/50'}`}>
                    <span className="flex min-w-0 items-center gap-2">
                      <OrderChip order={o} /><span className="cds-ident text-[0.6875rem] text-muted-foreground">{o.number}</span>
                      <span className="text-sm font-semibold">{versionName(data, o.commit)}</span>
                      <span className="ml-auto shrink-0"><TriggerMark order={o} /></span>
                    </span>
                    <span className="min-w-0 truncate text-xs">{o.note || o.subject}</span>
                    <span className="flex min-w-0 items-center gap-2 text-[0.6875rem] text-muted-foreground">
                      <span className="flex gap-0.5" aria-hidden>{items.map((i) => <span key={i.envId} className={`h-1.5 w-3 rounded-full ${i.state === 'success' ? 'bg-ok' : i.state === 'failed' || i.state === 'rejected' ? 'bg-bad' : i.state === 'running' ? 'bg-warn' : 'bg-[hsl(var(--hairline-strong))]'}`} />)}</span>
                      <span>{done}/{items.length} 个环境 · {o.waves.length} 波</span>
                      <span className="ml-auto shrink-0">{actorName(o.createdBy)} · {relTime(o.scheduledAt && o.status === 'scheduled' ? o.scheduledAt : o.createdAt, now)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
            {!list.length ? <li className="px-3 py-8 text-center text-xs text-muted-foreground">{tab === 'approval' ? '没有在等审批的。' : tab === 'scheduled' ? '没有计划中的发布。' : '这里还没有发布单。'}</li> : null}
          </ul>
        </section>

        <section aria-label="发布单详情" className={`${PANEL} min-w-0 p-3 sm:p-4 ${mobileDetail ? '' : 'max-lg:hidden'}`}>
          <button type="button" className="mb-2 inline-flex min-h-[3.25rem] items-center gap-1 text-xs text-muted-foreground lg:hidden" onClick={() => setMobileDetail(false)}><ChevronLeft className="h-4 w-4" />全部发布单</button>
          {order ? <OrderDetail data={data} order={order} actions={actions} busy={busy} selectedEnvId={envId} onSelectEnv={setEnvId} /> : <p className="text-sm text-muted-foreground">还没有发布单。</p>}
        </section>
      </div>
    </div>
  );
}
