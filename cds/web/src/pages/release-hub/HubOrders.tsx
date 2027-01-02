/**
 * 发布单视图：左边是发布单（进行中 / 待审批 / 计划 / 已结束），右边是选中那张的分波、审批、实时输出和经过。
 * 每个环境现在跑哪版看「环境」，这里不重复列。
 */
import { useEffect, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { actorName, relTime, versionName, type HubData, type HubOrder } from './hubModel';
import { OrderChip, OrderDetail, PANEL, type OrderActions } from './HubParts';

type Tab = 'active' | 'approval' | 'scheduled' | 'ended';
const TAB_OF = (o: HubOrder): Tab => (o.status === 'scheduled' ? 'scheduled' : ['success', 'failed', 'partial', 'cancelled'].includes(o.status) ? 'ended' : 'active');
const pendingApproval = (o: HubOrder) => o.waves.some((w) => w.items.some((i) => i.approval && !i.approval.approvedAt && !i.approval.rejectedAt && ['queued', 'awaiting-approval'].includes(i.state)));

export function HubOrders({ data, actions, busy, focusOrderId }: {
  data: HubData; actions: OrderActions; busy: boolean; focusOrderId?: string;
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
      <div className="grid min-w-0 items-start gap-3 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <section aria-label="发布单" className={`${PANEL} flex flex-col p-2 ${mobileDetail ? 'max-lg:hidden' : ''}`}>
          <div className="flex shrink-0 gap-0.5 overflow-x-auto pb-1 cds-hscroll-clean" role="tablist" aria-label="发布单分组" data-cds-scroll-fade="true">
            {tabs.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} data-tab={id} onClick={() => { setTab(id); setSelected(lists[id][0]?.id); }}
                className={`rh-tab h-8 shrink-0 whitespace-nowrap rounded-lg px-3 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 ${tab === id ? 'bg-[hsl(var(--surface-sunken))] text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
                {label}{lists[id].length ? <span className={`ml-1 tabular-nums ${id === 'approval' ? 'text-warn' : 'text-muted-foreground'}`}>{lists[id].length}</span> : null}
              </button>
            ))}
          </div>
          <ul className="flex min-h-0 flex-col gap-0.5" role="tabpanel" data-order-count={list.length}>
            {list.map((o) => {
              const items = o.waves.flatMap((w) => w.items);
              const done = items.filter((i) => i.state === 'success').length;
              return (
                <li key={o.id} className={`rh-row flex min-w-0 flex-col px-3 py-2 ${order?.id === o.id ? 'bg-primary/5' : ''}`}>
                  <span className="flex min-w-0 items-center gap-2">
                    <button type="button" data-order-row={o.id} aria-current={order?.id === o.id ? 'true' : undefined} onClick={() => { setSelected(o.id); setEnvId(undefined); setMobileDetail(true); }} className="rh-hit min-w-0 truncate text-sm font-medium">{o.note || o.subject}</button>
                    <span className="ml-auto shrink-0"><OrderChip order={o} /></span>
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="min-w-0 truncate">{o.number} · <span className="font-mono">{versionName(data, o.commit)}</span> · {done}/{items.length} 个环境</span>
                    <span className="ml-auto shrink-0">{actorName(o.createdBy)} · {relTime(o.scheduledAt && o.status === 'scheduled' ? o.scheduledAt : o.createdAt, now)}</span>
                  </span>
                </li>
              );
            })}
            {!list.length ? <li className="px-3 py-3 text-sm text-muted-foreground">{tab === 'approval' ? '没有在等审批的。' : tab === 'scheduled' ? '没有计划中的发布。' : '这里还没有发布单。'}</li> : null}
          </ul>
        </section>

        <section aria-label="发布单详情" className={`${PANEL} p-3 sm:p-4 ${mobileDetail ? '' : 'max-lg:hidden'}`}>
          <button type="button" className="rh-link mb-2 inline-flex min-h-8 items-center gap-1 text-xs text-muted-foreground lg:hidden" onClick={() => setMobileDetail(false)}><ChevronLeft className="h-4 w-4" />全部发布单</button>
          {order ? <OrderDetail data={data} order={order} actions={actions} busy={busy} selectedEnvId={envId} onSelectEnv={setEnvId} /> : <p className="text-sm text-muted-foreground">还没有发布单。</p>}
        </section>
      </div>
    </div>
  );
}
