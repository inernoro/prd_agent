/**
 * 环境视图：一张表回答「每个环境跑哪一版、健不健康、在不在发、落后多少」。
 * 勾选几个环境，底部出现「发布到这些环境」，进同一个新建发布对话框。
 */
import { useEffect, useMemo, useState } from 'react';
import { CalendarClock, Plus, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { actorName, failing, relTime, type ComposerIntent, type HubData, type HubEnvironment } from './hubModel';
import { Segmented } from './dialogKit';
import { EnvStatus, HealthLine, PANEL, VersionMark } from './HubParts';

type Filter = 'all' | 'busy' | 'attention' | 'behind';

function needsAttention(env: HubEnvironment): boolean {
  return Boolean(failing(env) || env.health.status === 'degraded' || env.health.status === 'down' || env.activity?.state === 'awaiting-approval');
}

const COLS = 'lg:grid-cols-[2rem_minmax(9rem,1.1fr)_minmax(8rem,1fr)_minmax(9rem,1fr)_minmax(10rem,1.1fr)_minmax(7rem,0.8fr)_auto]';

export function HubEnvironments({ data, onOpenEnv, onCompose, onAddEnv, onPicking }: {
  data: HubData; onOpenEnv: (id: string) => void; onCompose: (intent: ComposerIntent) => void; onAddEnv: () => void;
  /** 有没有勾着环境：勾了之后主按钮换成底下那条 */
  onPicking: (on: boolean) => void;
}): JSX.Element {
  const [filter, setFilter] = useState<Filter>('all');
  const [picked, setPicked] = useState<string[]>([]);
  const now = Date.parse(data.now);
  useEffect(() => { onPicking(picked.length > 0); return () => onPicking(false); }, [picked.length, onPicking]);
  const counts = useMemo(() => ({
    all: data.environments.length,
    busy: data.environments.filter((e) => e.activity && e.activity.state !== 'scheduled').length,
    attention: data.environments.filter(needsAttention).length,
    behind: data.environments.filter((e) => e.behind !== 0).length,
  }), [data.environments]);
  const shown = data.environments.filter((e) => filter === 'all' || (filter === 'busy' ? e.activity && e.activity.state !== 'scheduled' : filter === 'attention' ? needsAttention(e) : e.behind !== 0));
  const toggle = (id: string) => setPicked((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  const groups: Array<[string, HubEnvironment[]]> = [['内部', shown.filter((e) => e.group === 'internal')], ['客户', shown.filter((e) => e.group === 'customer')]];
  const filters: Array<[Filter, string]> = [['all', '全部'], ['busy', '在发'], ['attention', '要处理'], ['behind', '不是最新']];

  return (
    <div className="flex min-w-0 flex-col gap-3" data-hub-view="environments">
      <section aria-label="环境" className={`${PANEL} p-2`} data-env-count={shown.length}>
        <div className="flex min-w-0 items-center justify-between gap-2 pb-1">
          {/* 没有的那几类不摆出来：筛不出东西的按钮只会让人多看一眼 */}
          <Segmented label="筛选环境" value={filter} onChange={setFilter} options={filters.filter(([id]) => id === 'all' || id === filter || counts[id]).map(([id, label]) => ({ value: id, label: <>{label} <span className="tabular-nums text-muted-foreground">{counts[id]}</span></>, attrs: { 'data-filter': id } }))} />
          <Button variant="ghost" size="sm" onClick={onAddEnv} data-action="add-env" aria-label="加环境"><Plus /><span className="max-sm:hidden">加环境</span></Button>
        </div>
        {groups.filter(([, list]) => list.length).map(([label, list], gi) => (
          <section key={label} aria-label={label}>
            <div className={`flex min-h-8 items-center justify-between gap-3 px-3 text-xs text-muted-foreground lg:grid ${COLS}`}>
              <button type="button" aria-label={`${list.every((e) => picked.includes(e.id)) ? '全不选' : '全选'}${label}环境`} className="rh-link rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 max-lg:order-2" onClick={() => {
                const ids = list.map((e) => e.id); const all = ids.every((id) => picked.includes(id));
                setPicked((cur) => (all ? cur.filter((id) => !ids.includes(id)) : [...new Set([...cur, ...ids])]));
              }}>{list.every((e) => picked.includes(e.id)) ? '取消' : '全选'}</button>
              <h2 className="text-sm font-semibold text-foreground">{label}</h2>
              {/* 列名只在第一组上面写一次 */}
              {['线上版本', '现在', '健康 · 24 小时', '上次上线'].map((t) => <span key={t} className="max-lg:hidden">{gi ? '' : t}</span>)}<span className="w-16 max-lg:hidden" />
            </div>
            <ul className="flex flex-col gap-0.5">
              {list.map((env) => (
                <li key={env.id} data-env-row={env.id} className={`rh-row grid min-h-[3.125rem] min-w-0 grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-1.5 ${COLS} ${picked.includes(env.id) ? 'bg-primary/5' : ''}`}>
                  <label className="flex h-9 items-center max-lg:row-span-2"><input type="checkbox" aria-label={`选择 ${env.name}`} className="h-4 w-4 accent-[hsl(var(--primary))]" checked={picked.includes(env.id)} onChange={() => toggle(env.id)} /></label>
                  <span className="flex min-w-0 flex-col">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <button type="button" onClick={() => onOpenEnv(env.id)} data-action="open-env" className="rh-hit min-w-0 truncate text-sm font-medium">{env.name}</button>
                      {env.rule ? <span title={env.rule.text} className="text-muted-foreground">{env.rule.kind === 'push' ? <Zap className="h-3 w-3" /> : <CalendarClock className="h-3 w-3" />}</span> : null}
                    </span>
                    <span className="cds-ident block truncate text-xs text-muted-foreground max-lg:hidden">{env.host || '不通过 SSH 发布'}</span>
                  </span>
                  <span className="min-w-0 max-lg:col-start-2 max-lg:row-start-2">
                    <VersionMark data={data} sha={env.commit} />
                    {env.behind ? <span className="ml-1.5 text-xs text-warn">差 {env.behind} 个提交</span> : !env.commit ? null : env.behind === 0 ? <span className="ml-1.5 text-xs text-ok">最新</span> : <span className="ml-1.5 text-xs text-muted-foreground" title={env.behindReason}>和主干比不了</span>}
                  </span>
                  <span className="min-w-0 max-lg:col-start-3 max-lg:row-start-1 max-lg:justify-self-end"><EnvStatus env={env} /></span>
                  <span className="min-w-0 max-lg:col-start-3 max-lg:row-start-2 max-lg:justify-self-end"><HealthLine env={env} /></span>
                  <span className="hidden min-w-0 text-xs text-muted-foreground lg:block">{env.releasedAt ? `${actorName(env.releasedBy)} · ${relTime(env.releasedAt, now)}` : '-'}</span>
                  <span className="hidden w-16 justify-self-end lg:block"><Button size="sm" variant="soft" onClick={() => onCompose({ envIds: [env.id] })} data-action="row-release">发布</Button></span>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {!shown.length ? <p className="px-3 py-3 text-sm text-muted-foreground">没有符合条件的环境。</p> : null}
      </section>

      {picked.length ? (
        <div className="cds-bl-card sticky bottom-3 z-20 mx-auto flex w-full max-w-xl items-center justify-between gap-2 py-2 pl-4 pr-2" data-selection-bar>
          <span className="min-w-0 truncate text-sm">已选 {picked.length} 个 <span className="text-muted-foreground">{data.environments.filter((e) => picked.includes(e.id)).map((e) => e.short).join('、')}</span></span>
          <span className="flex shrink-0 gap-1.5">
            <Button variant="ghost" size="sm" onClick={() => setPicked([])}>清空</Button>
            <Button size="sm" onClick={() => onCompose({ envIds: picked })} data-action="compose-picked">发布到这些环境</Button>
          </span>
        </div>
      ) : null}
    </div>
  );
}
