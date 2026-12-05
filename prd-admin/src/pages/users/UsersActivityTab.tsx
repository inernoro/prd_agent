import { useCallback, useEffect, useRef, useState } from 'react';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { getUserInsightsFeed, type InsightsEvent, type InsightsPersonRef } from '@/services';
import { EventList } from './UserEventList';

/** 团队动态：谁在什么时候做了什么，按功能筛。数据来自操作记录（activity_logs）。 */
export function UsersActivityTab({ module, onModuleChange, onOpenUser }: {
  module: string;
  onModuleChange: (module: string) => void;
  onOpenUser: (userId: string) => void;
}) {
  const [items, setItems] = useState<InsightsEvent[]>([]);
  const [people, setPeople] = useState<Record<string, InsightsPersonRef>>({});
  const [modules, setModules] = useState<Array<{ key: string; label: string }>>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (before?: string) => {
    const s = before ? seq.current : ++seq.current;
    if (before) setLoadingMore(true); else { setLoading(true); setItems([]); }
    setError(null);
    try {
      const res = await getUserInsightsFeed({ module: module || undefined, before, limit: 50 });
      if (s !== seq.current) return;
      if (!res.success) { setError(res.error?.message || '读取动态失败'); return; }
      setItems((prev) => before ? [...prev, ...res.data.items] : res.data.items);
      setPeople((prev) => ({ ...prev, ...res.data.people }));
      setModules(res.data.modules);
      setHasMore(res.data.hasMore);
    } catch {
      if (s === seq.current) setError('读取动态失败，请检查网络后重试');
    } finally {
      if (s === seq.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [module]);

  useEffect(() => { void load(); }, [load]);

  const options = [{ value: '', label: '全部' }, ...modules.map((m) => ({ value: m.key, label: m.label }))];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="no-scrollbar -mx-1 overflow-x-auto px-1 pt-1">
        <SegmentPills dense ariaLabel="按功能筛选" options={options} value={module} onChange={(v) => onModuleChange(v)} />
      </div>
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto pb-6" style={{ overscrollBehavior: 'contain' }}>
        <div className="max-w-[760px]">
          {loading ? <MapSectionLoader text="正在读取动态…" /> : error && items.length === 0 ? (
            <div className="py-16 text-center text-[13px] text-token-muted" role="alert">
              {error}
              <div className="mt-3"><Button variant="secondary" size="xs" onClick={() => void load()}>重试</Button></div>
            </div>
          ) : items.length === 0 ? (
            <p className="py-16 text-center text-[13px] text-token-muted">这个范围里还没有记录。</p>
          ) : (
            <>
              <EventList events={items} people={people} showActor onOpenUser={onOpenUser} />
              {hasMore && (
                <div className="mt-4">
                  <Button variant="secondary" size="xs" disabled={loadingMore} onClick={() => void load(items[items.length - 1]?.createdAt)}>
                    {loadingMore ? <MapSpinner size={12} /> : null}
                    {loadingMore ? '读取中' : '更早的'}
                  </Button>
                </div>
              )}
              {error && <p className="mt-2 text-[12px]" style={{ color: 'var(--semantic-danger-text)' }} role="alert">{error}</p>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
