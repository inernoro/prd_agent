import type { InsightsEvent, InsightsPersonRef } from '@/services';
import { PersonAvatar, beijingDate, dayHeading, hhmm } from './insightsParts';

/**
 * 操作记录按天分组。
 * - 团队动态（showActor）：每行带做事的人。
 * - 某个人的动态（subjectId）：做事的人不是他时，说明是管理员对他做的，标出是谁。
 */
export function EventList({ events, people, showActor, subjectId, onOpenUser }: {
  events: InsightsEvent[];
  people: Record<string, InsightsPersonRef>;
  showActor?: boolean;
  subjectId?: string;
  onOpenUser?: (userId: string) => void;
}) {
  const groups: Array<{ day: string; items: InsightsEvent[] }> = [];
  for (const e of events) {
    const day = beijingDate(e.createdAt);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.items.push(e);
    else groups.push({ day, items: [e] });
  }
  return (
    <div>
      {groups.map((g) => (
        <section key={g.day} className="mb-3">
          <h4 className="py-1.5 text-[12px] font-semibold text-token-muted">{dayHeading(g.day)}</h4>
          <ul>
            {g.items.map((e) => {
              const actor = people[e.actorId];
              const byAdmin = !!subjectId && e.actorId !== subjectId;
              const targetPerson = e.module === 'system' && e.targetId ? people[e.targetId] : undefined;
              return (
                <li key={e.id} className="flex items-center gap-2.5 border-b border-token-subtle py-2 text-[12.5px] last:border-b-0">
                  <span className="w-10 shrink-0 text-[11.5px] tabular-nums text-token-muted">{hhmm(e.createdAt)}</span>
                  {showActor && (
                    <button type="button" className="shrink-0 cursor-pointer disabled:cursor-default" disabled={!actor} onClick={() => onOpenUser?.(e.actorId)} title={actor?.displayName ?? '账号已删除'}>
                      <PersonAvatar person={actor} size={22} />
                    </button>
                  )}
                  <span className="min-w-0 flex-1 truncate leading-5">
                    {(showActor || byAdmin) && (
                      <button type="button" className="mr-1 cursor-pointer font-semibold text-token-primary enabled:hover:underline disabled:cursor-default" disabled={!actor} onClick={() => onOpenUser?.(e.actorId)}>
                        {actor?.displayName ?? '已删除用户'}
                      </button>
                    )}
                    <span className="text-token-secondary">{e.actionLabel}</span>
                    {targetPerson && !subjectId ? (
                      <button type="button" className="ml-1 cursor-pointer text-token-primary hover:underline" onClick={() => onOpenUser?.(targetPerson.userId)}>{targetPerson.displayName}</button>
                    ) : e.targetTitle && !(byAdmin && e.module === 'system') ? (
                      <span className="ml-1 text-token-primary">{e.targetTitle}</span>
                    ) : null}
                  </span>
                  {/* 功能名放在行尾：一行读完，宽屏上也不空着半边 */}
                  <span className="shrink-0 text-[11.5px] text-token-muted">{e.moduleLabel}{byAdmin ? ' · 管理员操作' : ''}</span>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
