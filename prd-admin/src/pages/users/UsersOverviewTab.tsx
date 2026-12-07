import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { Button } from '@/components/design/Button';
import { GlassCard } from '@/components/design/GlassCard';
import { getUserInsightsOverview, type UserInsightsOverview, type UserScope, type InsightsFeature } from '@/services';
import { AvatarStack, CompareArea, Delta, MiniColumns, PersonAvatar, Section, Sparkline, beijingDate, dayHeading, fmtAgo, money, useHoverTip } from './insightsParts';

/** 待处理的几类人：顺序就是排查的先后，计数为 0 的淡下去但不藏起来（让人知道这一项查过了）。 */
const ATTENTION: Array<{ scope: UserScope; label: string; key: keyof UserInsightsOverview['members']; tone?: 'danger' | 'warning' }> = [
  { scope: 'locked', label: '登录锁定', key: 'locked', tone: 'danger' },
  { scope: 'disabled', label: '已禁用', key: 'disabled' },
  { scope: 'idle30', label: '30 天未活跃', key: 'idle30', tone: 'warning' },
  { scope: 'never', label: '从未登录', key: 'never' },
  { scope: 'noperm', label: '未分配权限', key: 'noPermission' },
  { scope: 'nosso', label: '没绑米多 SSO', key: 'noSso' },
  { scope: 'bot', label: '机器人', key: 'bots' },
];

const TONE_DOT: Record<string, string> = {
  danger: 'var(--semantic-danger-text)',
  warning: 'var(--semantic-warning-text)',
};

export function UsersOverviewTab({ onOpenScope, onOpenUser, onOpenFeed }: {
  onOpenScope: (scope: UserScope | null) => void;
  onOpenUser: (userId: string) => void;
  onOpenFeed: (module?: string) => void;
}) {
  const [data, setData] = useState<UserInsightsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const s = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await getUserInsightsOverview();
      if (s !== seq.current) return;
      if (res.success) setData(res.data);
      else setError(res.error?.message || '读取概况失败');
    } catch {
      if (s === seq.current) setError('读取概况失败，请检查网络后重试');
    } finally {
      if (s === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (!data) {
    return loading
      ? <MapSectionLoader text="正在统计成员、调用和各功能用量…" />
      : (
        <div className="py-16 text-center text-[13px] text-token-muted" role="alert">
          {error}
          <div className="mt-3"><Button variant="secondary" size="xs" onClick={() => void load()}>重试</Button></div>
        </div>
      );
  }

  const n = data.dates.length;
  const last14 = (a: number[]) => a.slice(n - 14);
  const prev14 = (a: number[]) => a.slice(n - 28, n - 14);
  const m = data.members;
  const p = data.people;

  const kpis = [
    {
      label: '成员', value: m.humans.toLocaleString(), scope: 'human' as UserScope,
      sub: <span className="text-[12px] text-token-muted"><span style={{ color: m.new30 ? 'var(--semantic-success-text)' : undefined }}>+{m.new30}</span> 近 30 天加入</span>,
      spark: null,
    },
    { label: '今天在用', value: data.active.today, scope: 'active7' as UserScope, sub: <Delta current={data.active.today} previous={data.active.yesterday} label="昨天" />, spark: last14(data.active.daily) },
    { label: '近 7 天在用', value: data.active.last7, scope: 'active7' as UserScope, sub: <Delta current={data.active.last7} previous={data.active.prev7} label="前 7 天" />, spark: last14(data.active.daily) },
    { label: '近 7 天模型调用', value: data.llm.last7Calls.toLocaleString(), sub: <Delta current={data.llm.last7Calls} previous={data.llm.prev7Calls} label="前 7 天" />, spark: last14(data.llm.dailyCalls) },
    {
      label: '近 7 天花费', value: money(data.llm.last7CostUsd),
      sub: <Delta current={data.llm.last7CostUsd} previous={data.llm.prev7CostUsd} label="前 7 天" format={money} neutral />,
      spark: last14(data.llm.dailyCostUsd),
      note: data.llm.unpricedCalls > 0 ? `${data.llm.unpricedCalls.toLocaleString()} 次缺单价未计入` : undefined,
    },
  ];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-6" style={{ overscrollBehavior: 'contain' }}>
      {/* 关键数字：每个都能点进对应名单 */}
      <div className="grid grid-cols-2 gap-x-5 gap-y-3 pt-1 sm:grid-cols-3 lg:grid-cols-5 lg:gap-x-0">
        {kpis.map((k, i) => {
          const body = (
            <>
              <span className="block text-[12px] text-token-muted">{k.label}</span>
              <span className="mt-0.5 block text-[28px] font-semibold leading-9 tracking-tight tabular-nums text-token-primary">{k.value}</span>
              {k.sub}
              {k.spark ? <Sparkline values={k.spark} /> : <div className="h-[32px]" />}
              {k.note && <span className="mt-1 block truncate text-[11px] text-token-muted" title={k.note}>{k.note}</span>}
            </>
          );
          // 窄屏两三列时左边齐平；宽屏一行五个时用细线隔开，第一个贴左
          // 分隔线画在伪元素上：按钮有圆角（悬停底色），直接用左边框会被圆角弯成弧线
          const cls = `relative flex min-w-0 flex-col justify-start py-1 text-left lg:px-4 ${i === 0 ? 'lg:pl-0' : 'lg:before:absolute lg:before:inset-y-2 lg:before:left-0 lg:before:w-px lg:before:bg-[var(--border-subtle)]'}`;
          return k.scope
            ? <button key={k.label} type="button" className={`${cls} cursor-pointer rounded-lg hover-bg-soft`} onClick={() => onOpenScope(k.scope!)}>{body}</button>
            : <div key={k.label} className={cls}>{body}</div>;
        })}
      </div>

      {/* 待处理：点了就是那群人 */}
      <div className="mt-4 flex flex-wrap items-center gap-1.5">
        {ATTENTION.map((a) => {
          const count = m[a.key];
          return (
            <button
              key={a.scope}
              type="button"
              onClick={() => onOpenScope(a.scope)}
              className="toolbar-fill inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12.5px] text-token-secondary"
              style={{ opacity: count ? 1 : 0.55 }}
            >
              <span className="h-[7px] w-[7px] rounded-full" style={{ background: a.tone ? TONE_DOT[a.tone] : 'var(--text-muted)' }} />
              {a.label}
              <b className="tabular-nums text-token-primary">{count}</b>
            </button>
          );
        })}
        <button type="button" className="ml-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2 text-[12px] text-token-muted hover-bg-soft" onClick={() => void load()} disabled={loading} title="重新统计">
          <RefreshCw size={12} />
          {new Date(data.generatedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })} 统计
        </button>
      </div>

      <div className="mt-6 grid gap-8 lg:grid-cols-[minmax(0,1fr)_280px] xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <Section
            title={<span title="当天至少有一次成功的写操作（新建、提交、发布、生成等）才算在用，只打开页面不算">每天在用的人</span>}
            right={<>
              <span className="inline-flex items-center gap-1.5"><i className="inline-block h-[2px] w-3.5" style={{ background: 'var(--accent-primary)' }} />近 14 天</span>
              <span className="inline-flex items-center gap-1.5"><i className="inline-block w-3.5 border-t-[1.5px] border-dashed" style={{ borderColor: 'var(--text-muted)' }} />前 14 天</span>
            </>}
          >
            <CompareArea current={last14(data.active.daily)} previous={prev14(data.active.daily)} labels={data.dates.slice(n - 14)} unit="人" />
          </Section>

          <Section className="mt-7" title="各功能近 28 天" right="深色柱为近 7 天">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3">
              {data.features.map((f) => <FeatureCard key={f.module} f={f} humans={m.humans} dates={data.dates} people={p} onOpen={() => onOpenFeed(f.module)} />)}
            </div>
          </Section>
        </div>

        <aside className="min-w-0 space-y-7">
          <Section title="调用模型最多" right="近 28 天">
            {data.topLlmUsers.length === 0 ? <p className="text-[12.5px] text-token-muted">近 28 天没有模型调用。</p> : (
              <ul className="space-y-0.5">
                {data.topLlmUsers.map((u) => {
                  const max = data.topLlmUsers[0].count || 1;
                  // 调用记录还在、账号已删的人：照样计数，但没有个人页可开
                  const gone = !p[u.userId];
                  return (
                    <li key={u.userId}>
                      <button type="button" disabled={gone} title={gone ? `账号已删除（${u.userId}）` : undefined} onClick={() => onOpenUser(u.userId)} className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg py-1.5 text-left text-[12.5px] hover-bg-soft disabled:cursor-default">
                        <PersonAvatar person={p[u.userId]} size={22} />
                        <span className="w-16 shrink-0 truncate text-token-primary">{p[u.userId]?.displayName ?? '已删除用户'}</span>
                        <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-token-nested"><i className="block h-full rounded-full" style={{ width: `${u.count / max * 100}%`, background: 'var(--text-muted)' }} /></span>
                        <span className="w-12 shrink-0 text-right tabular-nums text-token-muted">{u.count.toLocaleString()}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          <PeopleList
            title="好久没来"
            right={`${m.idle30} 人`}
            ids={data.idleUsers}
            people={p}
            meta={(id) => p[id]?.lastActiveAt ? fmtAgo(p[id]?.lastActiveAt) : '从未登录'}
            empty="30 天内大家都来过。"
            onOpenUser={onOpenUser}
            more={m.idle30 > data.idleUsers.length ? { label: `全部 ${m.idle30} 人`, onClick: () => onOpenScope('idle30') } : undefined}
          />

          <PeopleList
            title="新加入"
            right={`近 30 天 ${m.new30} 人`}
            ids={data.newcomers}
            people={p}
            meta={(id) => `${p[id] ? dayHeading(beijingDate(p[id].createdAt)) : ''} · ${p[id]?.lastActiveAt ? '已用过' : '还没用过'}`}
            empty="近 30 天没有新成员。"
            onOpenUser={onOpenUser}
          />

          <Section title="最近的管理操作" right={<button type="button" className="cursor-pointer text-token-accent" onClick={() => onOpenFeed('system')}>全部</button>}>
            {data.adminOps.length === 0 ? <p className="text-[12.5px] text-token-muted">还没有记录。</p> : (
              <ul className="space-y-0.5">
                {data.adminOps.map((op) => {
                  const target = op.targetId ? p[op.targetId] : undefined;
                  return (
                    <li key={op.id}>
                      <button type="button" disabled={!target} onClick={() => target && onOpenUser(target.userId)} className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg py-1.5 text-left text-[12.5px] hover-bg-soft disabled:cursor-default">
                        <PersonAvatar person={p[op.actorId]} size={22} />
                        <span className="min-w-0 flex-1">
                          <span className="text-token-primary">{p[op.actorId]?.displayName ?? '已删除用户'}</span>
                          <span className="text-token-secondary"> {op.actionLabel}</span>
                          {(target || op.targetTitle) && <span className="text-token-primary"> {target?.displayName ?? op.targetTitle}</span>}
                        </span>
                        <span className="shrink-0 text-[11.5px] text-token-muted">{fmtAgo(op.createdAt)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>
        </aside>
      </div>
    </div>
  );
}

function FeatureCard({ f, humans, dates, people, onOpen }: { f: InsightsFeature; humans: number; dates: string[]; people: UserInsightsOverview['people']; onOpen: () => void }) {
  const tip = useHoverTip();
  const top = f.topUsers[0] ? people[f.topUsers[0].userId] : undefined;
  return (
    <GlassCard interactive onClick={onOpen} className="min-w-0 cursor-pointer p-4">
      <div className="flex items-baseline gap-2">
        <span className="text-[13px] font-semibold text-token-primary">{f.label}</span>
        <span className="ml-auto text-[12px] tabular-nums text-token-muted">{f.users} 人 · {humans ? Math.round(f.users / humans * 100) : 0}%</span>
      </div>
      <div className="mt-1.5 text-[24px] font-semibold leading-8 tracking-tight tabular-nums text-token-primary">
        {f.actions.toLocaleString()}<span className="ml-1 text-[12px] font-normal tracking-normal text-token-muted">次操作</span>
      </div>
      <div className="my-2.5">
        <MiniColumns
          values={f.daily}
          onHover={(i, e) => tip.show(e, <><b>{dates[i]?.slice(5)}</b> · {f.daily[i]} 次</>)}
          onLeave={tip.hide}
        />
      </div>
      <div className="flex min-w-0 items-center gap-2 text-[11.5px] text-token-muted">
        <AvatarStack people={f.topUsers.map((u) => people[u.userId])} max={4} />
        <span className="truncate">{top ? `${top.displayName} 做得最多（${f.topUsers[0].count} 次）` : '近 28 天没人用'}</span>
      </div>
      {tip.node}
    </GlassCard>
  );
}

function PeopleList({ title, right, ids, people, meta, empty, onOpenUser, more }: {
  title: string;
  right: string;
  ids: string[];
  people: UserInsightsOverview['people'];
  meta: (id: string) => string;
  empty: string;
  onOpenUser: (id: string) => void;
  more?: { label: string; onClick: () => void };
}) {
  return (
    <Section title={title} right={right}>
      {ids.length === 0 ? <p className="text-[12.5px] text-token-muted">{empty}</p> : (
        <ul className="space-y-0.5">
          {ids.map((id) => (
            <li key={id}>
              <button type="button" onClick={() => onOpenUser(id)} className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg py-1.5 text-left text-[12.5px] hover-bg-soft">
                <PersonAvatar person={people[id]} size={22} />
                <span className="min-w-0 flex-1 truncate text-token-primary">{people[id]?.displayName ?? id}</span>
                <span className="shrink-0 text-[11.5px] text-token-muted">{meta(id)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {more && <Button className="mt-2" variant="secondary" size="xs" onClick={more.onClick}>{more.label}</Button>}
    </Section>
  );
}
