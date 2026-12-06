import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, MoreHorizontal } from 'lucide-react';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { Breakdown, FigureRow } from '@/components/charts/Breakdown';
import { getRoleMeta } from '@/lib/roleConfig';
import type { UserRole } from '@/types/admin';
import { getUserInsightsPerson, type UserInsightsPerson } from '@/services';
import type { UserInsightsAccount } from '@/services/real/userInsights';
import { EventList } from './UserEventList';
import { PersonAvatar, Section, fmtAgo, hhmm, money, useHoverTip } from './insightsParts';

export type DetailAction =
  | 'role' | 'status' | 'logout' | 'password' | 'unlock' | 'name' | 'avatar'
  | 'authz' | 'ratelimit' | 'impersonate' | 'delete' | 'llm-logs' | 'system-logs' | 'more';

type Tab = 'events' | 'llm' | 'usage';
const TABS: Array<{ value: Tab; label: string }> = [
  { value: 'events', label: '动态' },
  { value: 'llm', label: '模型调用' },
  { value: 'usage', label: '功能使用' },
];

/**
 * 某个人：左边是账号和能对他做的事，右边是他最近做了什么。
 * 改动类操作（改角色、禁用、下线…）由上层的用户管理页执行，这里只负责发起；上层改完后递增 reloadKey 让这里重读。
 */
export function UserDetailView({ userId, reloadKey, backLabel = '返回', onBack, onAction, onOpenUser }: {
  userId: string;
  reloadKey: number;
  /** 从哪一段点进来就回哪一段，按钮写清楚 */
  backLabel?: string;
  onBack: () => void;
  onAction: (action: DetailAction, account: UserInsightsAccount, e?: MouseEvent<HTMLElement>) => void;
  onOpenUser: (userId: string) => void;
}) {
  const [data, setData] = useState<UserInsightsPerson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('events');
  const seq = useRef(0);

  const load = useCallback(async () => {
    const s = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await getUserInsightsPerson(userId);
      if (s !== seq.current) return;
      if (res.success) setData(res.data);
      else setError(res.error?.message || '读取这个人的记录失败');
    } catch {
      if (s === seq.current) setError('读取失败，请检查网络后重试');
    } finally {
      if (s === seq.current) setLoading(false);
    }
  }, [userId]);

  useEffect(() => { void load(); }, [load, reloadKey]);
  // 换了一个人就回到「动态」
  useEffect(() => { setData(null); setTab('events'); }, [userId]);

  const back = (
    <Button variant="ghost" size="xs" onClick={onBack}>
      <ArrowLeft size={13} className="mr-1" />{backLabel}
    </Button>
  );

  if (!data || data.user.userId !== userId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="pt-1">{back}</div>
        {loading ? <MapSectionLoader text="正在读取这个人的记录…" /> : (
          <div className="py-16 text-center text-[13px] text-token-muted" role="alert">
            {error}
            <div className="mt-3"><Button variant="secondary" size="xs" onClick={() => void load()}>重试</Button></div>
          </div>
        )}
      </div>
    );
  }

  const u = data.user;
  const isBot = u.userType.toLowerCase() === 'bot';
  const role = getRoleMeta(u.role as UserRole);
  const act = (a: DetailAction) => (e: MouseEvent<HTMLElement>) => onAction(a, u, e);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="pt-1">{back}</div>
      <div className="mt-3 grid min-h-0 flex-1 auto-rows-max gap-8 overflow-y-auto lg:auto-rows-auto lg:grid-cols-[320px_minmax(0,1fr)] lg:overflow-hidden" style={{ overscrollBehavior: 'contain' }}>
        {/* 左：账号与操作 */}
        <aside className="min-w-0 lg:overflow-y-auto lg:pb-6" style={{ overscrollBehavior: 'contain' }}>
          <div className="flex items-center gap-3">
            <PersonAvatar person={{ ...u, avatarUrl: u.avatarUrl }} size={56} />
            <div className="min-w-0">
              <div className="truncate text-[18px] font-semibold leading-7 text-token-primary">{u.displayName || u.username}</div>
              <div className="flex flex-wrap gap-x-2 text-[12px] text-token-muted">
                <span>@{u.username}</span><span>{role.label}</span>{isBot && <span>机器人</span>}
              </div>
            </div>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            <Tag tone={u.status === 'Active' ? 'success' : 'neutral'}>{u.status === 'Active' ? '已启用' : '已禁用'}</Tag>
            {u.isLocked && <Tag tone="danger">登录锁定 {Math.ceil(u.lockoutRemainingSeconds / 60)} 分钟</Tag>}
            {u.mustResetPassword && <Tag tone="warning">下次登录需改密码</Tag>}
          </div>

          <div className="mt-4 flex flex-wrap gap-1">
            {u.isLocked && <Button variant="secondary" size="xs" onClick={act('unlock')}>解除锁定</Button>}
            <Button variant="secondary" size="xs" onClick={act('role')}>改角色</Button>
            <Button variant="secondary" size="xs" onClick={act('status')}>{u.status === 'Active' ? '禁用' : '启用'}</Button>
            {!isBot && <Button variant="secondary" size="xs" onClick={act('logout')}>让他下线</Button>}
            {!isBot && <Button variant="secondary" size="xs" onClick={act('password')}>重置密码</Button>}
            <Button variant="secondary" size="xs" onClick={act('more')} aria-label="更多操作" title="更多操作"><MoreHorizontal size={14} /></Button>
          </div>

          <div className="mt-5 grid grid-cols-3 gap-1">
            {[
              { label: '近 30 天来过', value: `${data.activeDays} 天`, tab: null },
              { label: '模型调用', value: data.llm.calls.toLocaleString(), tab: 'llm' as Tab },
              { label: '操作', value: data.features.reduce((s, f) => s + f.count, 0).toLocaleString(), tab: 'usage' as Tab },
            ].map((f) => (
              <button
                key={f.label}
                type="button"
                disabled={!f.tab}
                onClick={() => f.tab && setTab(f.tab)}
                className="min-w-0 rounded-lg px-2 py-1.5 text-left enabled:cursor-pointer enabled:hover-bg-soft disabled:cursor-default"
              >
                <span className="block truncate text-[20px] font-semibold leading-7 tabular-nums text-token-primary">{f.value}</span>
                <span className="block truncate text-[11.5px] text-token-muted">{f.label}</span>
              </button>
            ))}
          </div>

          <Section className="mt-5" title="账号">
            <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-2 text-[12.5px]">
              <Kv k="加入时间">{new Date(u.createdAt).toLocaleDateString('zh-CN')}</Kv>
              <Kv k="最后登录">{u.lastLoginAt ? fmtAgo(u.lastLoginAt) : <span className="text-token-muted">从未</span>}</Kv>
              <Kv k="最后活跃">{u.lastActiveAt ? fmtAgo(u.lastActiveAt) : <span className="text-token-muted">从未</span>}</Kv>
              <Kv k="米多 SSO">{u.miduoSsoSubjectMasked ?? <span className="text-token-muted">未绑定</span>}</Kv>
            </dl>
          </Section>

          <Section className="mt-5" title="权限" right={<button type="button" className="cursor-pointer text-token-accent" onClick={act('authz')}>调整</button>}>
            <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-2 text-[12.5px]">
              <Kv k="系统角色">{u.systemRoleKey ? <span className="font-mono text-[12px]">{u.systemRoleKey}</span> : <span className="text-token-muted">按业务角色（{u.role === 'ADMIN' ? 'admin' : 'none'}）</span>}</Kv>
              <Kv k="单独放开">{u.permAllowCount} 项</Kv>
              <Kv k="单独收回">{u.permDenyCount} 项</Kv>
              <Kv k="调用限流"><button type="button" className="cursor-pointer text-token-accent" onClick={act('ratelimit')}>查看与设置</button></Kv>
            </dl>
          </Section>

          {data.groups.length > 0 && (
            <Section className="mt-5" title="所在群组" right={`${data.groups.length} 个`}>
              <div className="flex flex-wrap gap-1.5">
                {data.groups.map((g) => <span key={g.groupId} className="toolbar-fill inline-flex h-6 items-center rounded-full px-2.5 text-[12px] text-token-secondary" title={`${g.memberCount} 人`}>{g.name}</span>)}
              </div>
            </Section>
          )}
        </aside>

        {/* 右：他做了什么 */}
        <div className="flex min-h-0 min-w-0 flex-col">
          <div className="shrink-0"><SegmentPills dense semantics="tabs" ariaLabel="记录分类" options={TABS} value={tab} onChange={(v) => setTab(v)} /></div>
          <div className="mt-3 min-h-0 flex-1 lg:overflow-y-auto lg:pb-6" style={{ overscrollBehavior: 'contain' }}>
            <div className="max-w-[760px]">
              {tab === 'events' && (
                data.events.length === 0
                  ? <p className="py-12 text-center text-[13px] text-token-muted">{isBot ? '机器人账号没有操作记录。' : u.lastActiveAt ? '还没有记录在册的操作。' : '还没登录过。'}</p>
                  : <EventList events={data.events} people={data.people} subjectId={u.userId} onOpenUser={onOpenUser} />
              )}
              {tab === 'llm' && <LlmPanel data={data} onOpenLogs={act('llm-logs')} />}
              {tab === 'usage' && <UsagePanel data={data} />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function LlmPanel({ data, onOpenLogs }: { data: UserInsightsPerson; onOpenLogs: (e: MouseEvent<HTMLElement>) => void }) {
  const tip = useHoverTip();
  const l = data.llm;
  if (l.calls === 0) return <p className="py-12 text-center text-[13px] text-token-muted">近 30 天没有模型调用。</p>;
  const max = Math.max(...l.dailyCalls, 1);
  return (
    <div className="space-y-7">
      <FigureRow items={[
        { label: '调用', value: l.calls },
        { label: '失败', value: l.failed },
        { label: '输入 / 输出 Token', value: `${fmtTokens(l.inputTokens)} / ${fmtTokens(l.outputTokens)}` },
        { label: l.unpricedCalls ? `花费（${l.unpricedCalls} 次缺单价未计入）` : '花费', value: money(l.costUsd) },
      ]} />
      <Section title="每天调用" right="近 30 天">
        <div className="flex h-[84px] items-end gap-[3px]" onMouseLeave={tip.hide}>
          {l.dailyCalls.map((c, i) => {
            const f = l.dailyFailed[i] ?? 0;
            return (
              <div
                key={i}
                className="flex h-full min-w-0 flex-1 flex-col-reverse"
                onMouseMove={(e) => tip.show(e, <><b>{data.dates[i]?.slice(5)}</b><br />{c} 次{f ? `，失败 ${f}` : ''}</>)}
              >
                <i className="block" style={{ height: `${(c - f) / max * 100}%`, minHeight: c ? 2 : 0, background: 'var(--text-muted)' }} />
                {f > 0 && <i className="block" style={{ height: `${f / max * 100}%`, minHeight: 2, background: 'var(--semantic-danger-text)' }} />}
              </div>
            );
          })}
        </div>
        <div className="mt-1 flex justify-between text-[11px] text-token-muted"><span>{data.dates[0]?.slice(5)}</span><span>今天</span></div>
        {tip.node}
      </Section>
      <Breakdown title="用在哪些功能上" rows={l.byCaller.map((c) => ({ label: c.name, value: c.count, text: `${c.count} 次` }))} empty="没有记录" />
      <Section title="最近的调用" right={<button type="button" className="cursor-pointer text-token-accent" onClick={onOpenLogs}>全部调用日志</button>}>
        <table className="w-full text-[12.5px]">
          <tbody>
            {l.recent.map((r) => (
              <tr key={r.id} className="border-b border-token-subtle last:border-b-0">
                <td className="w-12 py-2 pr-2 tabular-nums text-token-muted">{hhmm(r.startedAt)}</td>
                <td className="max-w-[220px] truncate py-2 pr-3 text-token-primary">{r.caller}</td>
                <td className="max-w-[180px] truncate py-2 pr-3 font-mono text-[11.5px] text-token-muted">{r.model}</td>
                <td className="w-14 py-2 pr-2 text-right tabular-nums text-token-muted">{r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '-'}</td>
                <td className="w-14 py-2 text-right"><CallStatus status={r.status} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  );
}

function UsagePanel({ data }: { data: UserInsightsPerson }) {
  return (
    <div className="space-y-7">
      <FigureRow items={[
        { label: '生图任务', value: data.imageRuns },
        { label: '出图', value: data.images },
        { label: '提交的缺陷', value: data.defectsSubmitted },
        { label: '指派给他的缺陷', value: data.defectsReceived },
      ]} />
      <Breakdown title="近 30 天在各功能里的操作" rows={data.features.map((f) => ({ label: f.label, value: f.count, text: `${f.count} 次` }))} empty="近 30 天没有记录在册的操作。" />
    </div>
  );
}

function CallStatus({ status }: { status: string }) {
  const map: Record<string, { text: string; color: string }> = {
    succeeded: { text: '成功', color: 'var(--semantic-success-text)' },
    failed: { text: '失败', color: 'var(--semantic-danger-text)' },
    cancelled: { text: '取消', color: 'var(--text-muted)' },
    running: { text: '进行中', color: 'var(--semantic-info-text)' },
  };
  const s = map[status] ?? { text: status, color: 'var(--text-muted)' };
  return <span className="text-[12px]" style={{ color: s.color }}>{s.text}</span>;
}

function Tag({ tone, children }: { tone: 'success' | 'danger' | 'warning' | 'neutral'; children: ReactNode }) {
  return (
    <span className="inline-flex h-5 items-center rounded-md px-1.5 text-[11px] font-medium" style={{ background: `var(--semantic-${tone}-soft)`, color: `var(--semantic-${tone}-text)` }}>
      {children}
    </span>
  );
}

function Kv({ k, children }: { k: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-token-muted">{k}</dt>
      <dd className="min-w-0 truncate text-token-primary">{children}</dd>
    </>
  );
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}
