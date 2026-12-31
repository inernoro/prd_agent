/**
 * 环境视图：一张表回答「每个环境跑哪一版、健不健康、在不在发、落后多少」。
 * 勾选几个环境，底部出现「发布到这些环境」，进同一个新建发布对话框。
 */
import { useMemo, useState } from 'react';
import { CalendarClock, Plus, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { actorName, failing, relTime, type ComposerIntent, type HubData, type HubEnvironment } from './hubModel';
import { EnvStatus, HealthLine, PANEL, VersionMark } from './HubParts';

type Filter = 'all' | 'busy' | 'attention' | 'behind';

function needsAttention(env: HubEnvironment): boolean {
  return Boolean(failing(env) || env.health.status === 'degraded' || env.health.status === 'down' || env.activity?.state === 'awaiting-approval');
}

const COLS = 'lg:grid-cols-[2rem_minmax(9rem,1.1fr)_minmax(8rem,1fr)_minmax(9rem,1fr)_minmax(10rem,1.1fr)_minmax(7rem,0.8fr)_auto]';

export function HubEnvironments({ data, onOpenEnv, onCompose, onAddEnv }: {
  data: HubData; onOpenEnv: (id: string) => void; onCompose: (intent: ComposerIntent) => void; onAddEnv: () => void;
}): JSX.Element {
  const [filter, setFilter] = useState<Filter>('all');
  const [picked, setPicked] = useState<string[]>([]);
  const now = Date.parse(data.now);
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
    <div className="flex min-w-0 flex-col gap-3 pb-16" data-hub-view="environments">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-0.5 rounded-md border border-[hsl(var(--hairline))] p-0.5" role="radiogroup" aria-label="筛选环境">
          {filters.map(([id, label]) => (
            <button key={id} type="button" role="radio" aria-checked={filter === id} data-filter={id} onClick={() => setFilter(id)}
              className={`min-h-8 rounded-[0.3rem] px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.25rem] ${filter === id ? 'bg-[hsl(var(--surface-sunken))] text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
              {label} <span className="cds-ident">{counts[id]}</span>
            </button>
          ))}
        </div>
        <Button variant="outline" size="sm" className="max-sm:h-[3.25rem] max-sm:px-4" onClick={onAddEnv} data-action="add-env"><Plus />加环境</Button>
      </div>

      <div className={`${PANEL} min-w-0 overflow-hidden pb-1`} data-env-count={shown.length}>
        <div className={`hidden gap-3 border-b border-[hsl(var(--hairline))] px-3 py-2 text-[0.6875rem] text-muted-foreground lg:grid ${COLS}`}>
          <span /><span>环境</span><span>线上版本</span><span>现在</span><span>健康 · 24 小时</span><span>上次上线</span><span className="w-16" />
        </div>
        {groups.map(([label, list]) => list.length ? (
          <section key={label} aria-label={label}>
            <div className="flex items-center justify-between bg-[hsl(var(--surface-sunken))]/50 px-3 py-1.5 text-[0.6875rem] font-medium text-muted-foreground">
              <span>{label} · {list.length}</span>
              <button type="button" aria-label={`${list.every((e) => picked.includes(e.id)) ? '全不选' : '全选'}${label.split(' ')[0]}环境`} className="min-h-7 rounded px-1.5 max-sm:min-h-[3.25rem] max-sm:px-3 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60" onClick={() => {
                const ids = list.map((e) => e.id); const all = ids.every((id) => picked.includes(id));
                setPicked((cur) => (all ? cur.filter((id) => !ids.includes(id)) : [...new Set([...cur, ...ids])]));
              }}>{list.every((e) => picked.includes(e.id)) ? '全不选' : '全选'}</button>
            </div>
            <ul className="divide-y divide-[hsl(var(--hairline)/0.6)]">
              {list.map((env) => (
                <li key={env.id} data-env-row={env.id} className={`grid min-w-0 grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 py-2.5 ${COLS} ${picked.includes(env.id) ? 'bg-primary/5' : ''}`}>
                  <input type="checkbox" aria-label={`选择 ${env.name}`} className="h-4 w-4 scroll-my-3 accent-[hsl(var(--primary))] max-lg:row-span-2" checked={picked.includes(env.id)} onChange={() => toggle(env.id)} />
                  <button type="button" onClick={() => onOpenEnv(env.id)} data-action="open-env" className="min-w-0 max-sm:min-h-[3.25rem] rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium hover:underline">{env.name}</span>
                      {env.rule ? <span title={env.rule.text} className="text-muted-foreground">{env.rule.kind === 'push' ? <Zap className="h-3 w-3" /> : <CalendarClock className="h-3 w-3" />}</span> : null}
                    </span>
                    <span className="cds-ident block truncate text-[0.6875rem] text-muted-foreground">{env.host || '不通过 SSH 发布'}</span>
                  </button>
                  <span className="min-w-0 max-lg:col-start-2 max-lg:row-start-2">
                    <VersionMark data={data} sha={env.commit} />
                    {env.behind ? <span className="ml-1.5 text-[0.6875rem] text-warn">落后 {env.behind}</span> : !env.commit ? null : env.behind === 0 ? <span className="ml-1.5 text-[0.6875rem] text-ok">最新</span> : <span className="ml-1.5 text-[0.6875rem] text-muted-foreground" title={env.behindReason}>和主干比不了</span>}
                  </span>
                  <span className="min-w-0 max-lg:col-start-3 max-lg:row-start-1 max-lg:justify-self-end"><EnvStatus env={env} /></span>
                  <span className="min-w-0 max-lg:col-start-3 max-lg:row-start-2 max-lg:justify-self-end"><HealthLine env={env} /></span>
                  <span className="hidden min-w-0 text-xs text-muted-foreground lg:block">{env.releasedAt ? `${actorName(env.releasedBy)} · ${relTime(env.releasedAt, now)}` : '-'}</span>
                  <span className="hidden w-16 justify-self-end lg:block"><Button size="sm" variant="ghost" onClick={() => onCompose({ envIds: [env.id] })} data-action="row-release">发布</Button></span>
                </li>
              ))}
            </ul>
          </section>
        ) : null)}
        {!shown.length ? <p className="px-3 py-8 text-center text-sm text-muted-foreground">没有符合条件的环境。</p> : null}
      </div>

      {picked.length ? (
        <div className="sticky bottom-3 z-20 mx-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/40 bg-[hsl(var(--surface-raised))] px-3 py-2 shadow-lg" data-selection-bar>
          <span className="text-sm">已选 {picked.length} 个环境 <span className="text-muted-foreground">{data.environments.filter((e) => picked.includes(e.id)).map((e) => e.short).join('、')}</span></span>
          <span className="flex gap-1.5">
            <Button variant="ghost" size="sm" onClick={() => setPicked([])}>清空</Button>
            <Button size="sm" onClick={() => onCompose({ envIds: picked })} data-action="compose-picked">发布到这些环境</Button>
          </span>
        </div>
      ) : null}
    </div>
  );
}
