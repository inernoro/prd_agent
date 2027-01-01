import { useMemo, useState } from 'react';
import { ChevronRight, Maximize2 } from 'lucide-react';
import { SegmentPills } from '@/components/design/SegmentPills';
import type { ExperienceMapGroup, ExperienceMapLeaf } from '@/services/contracts/teamActivity';

type Row = { group: string; leaf: ExperienceMapLeaf };
type Select = (target: string, fallback: { label: string; metric: string; kind: string }) => void;
type Scope = 'all' | 'pain' | 'volume';

const rank = (leaf: ExperienceMapLeaf) => leaf.status === 'error' ? 2 : leaf.status === 'slow' ? 1 : 0;
const rate = (leaf: ExperienceMapLeaf) => leaf.status === 'error' ? leaf.errorRate : leaf.slowRate;

/** 用原始端点而非 treemap 的可见矩形。小流量错误不能因为分区放不下就丢失。 */
export function experienceRows(groups: ExperienceMapGroup[], scope: Scope) {
  const rows = groups.flatMap(group => group.leaves.map(leaf => ({ group: group.label, leaf })));
  return rows.filter(({ leaf }) => scope !== 'pain' || rank(leaf) > 0).sort(({ leaf: a }, { leaf: b }) => {
    if (scope !== 'volume') {
      const byStatus = rank(b) - rank(a);
      if (byStatus) return byStatus;
      if (rank(a) && rate(a) !== rate(b)) return rate(b) - rate(a);
    }
    return b.value - a.value || a.target.localeCompare(b.target);
  });
}

function Endpoint({ row, showGroup, onSelect }: { row: Row; showGroup: boolean; onSelect: Select }) {
  const { group, leaf } = row;
  const error = leaf.status === 'error';
  const label = `${group} · ${leaf.label}`;
  const name = (
    <span className="min-w-0 flex-1 text-left [overflow-wrap:anywhere]">
      <span className="block text-sm font-semibold leading-5 text-token-primary">{showGroup ? label : leaf.label}</span>
      <span className="mt-0.5 block text-xs leading-[18px] text-token-secondary">{leaf.target}</span>
    </span>
  );
  const count = <span className="shrink-0 text-[13px] font-medium tabular-nums text-token-secondary">{leaf.value.toLocaleString()} 次</span>;
  if (!rank(leaf)) return <div className="flex items-center gap-3 py-2.5">{name}{count}</div>;
  return (
    <button type="button" className="block w-full min-h-11 py-2.5 text-left active:opacity-70"
      onClick={() => onSelect(leaf.target, { label, metric: leaf.metric, kind: error ? 'api-error' : 'slow-endpoint' })}>
      <span className="flex items-start gap-2">
        {name}
        <span className="flex items-center gap-1">{count}<ChevronRight size={14} aria-hidden /></span>
      </span>
      <span className="mt-1 block text-[13px] font-medium tabular-nums [overflow-wrap:anywhere]"
        style={{ color: error ? 'var(--semantic-danger-text)' : 'var(--semantic-warning-text)' }}>
        {leaf.metric}{leaf.burstPct != null && leaf.burstPct >= 50 ? ` · 突增 ${leaf.burstPct}%` : ''}
      </span>
    </button>
  );
}

export function MobileExperience({ groups, bySite, onSelect, onMap }: {
  groups: ExperienceMapGroup[];
  bySite: boolean;
  onSelect: Select;
  onMap: (scope: 'all' | 'pain') => void;
}) {
  const [scope, setScope] = useState<Scope>('all');
  const [expanded, setExpanded] = useState(false);
  const rows = useMemo(() => experienceRows(groups, scope), [groups, scope]);
  if (bySite) {
    return (
      <div data-experience-list="sites">
        {groups.map(group => (
          <details key={group.key}>
            <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold text-token-primary">
              {group.label}
              <span className="ml-2 text-xs font-medium text-token-secondary">
                {group.leaves.length} 项 · {group.errorLeaves + group.slowLeaves} 个痛点
              </span>
            </summary>
            {experienceRows([group], 'all').map(row => (
              <Endpoint key={row.leaf.target} row={row} showGroup={false} onSelect={onSelect} />
            ))}
          </details>
        ))}
      </div>
    );
  }
  const preview = 6;
  return (
    <div data-experience-list="endpoints">
      <div className="flex items-center justify-between gap-2">
        <SegmentPills dense ariaLabel="端点范围" value={scope}
          options={[{ value: 'all', label: '全域' }, { value: 'pain', label: '痛点' }, { value: 'volume', label: '按调用量' }]}
          onChange={value => { setScope(value); setExpanded(false); }} />
        <button type="button" className="inline-flex min-h-11 shrink-0 items-center gap-1 text-[13px] font-medium text-token-secondary"
          onClick={() => onMap(scope === 'pain' ? 'pain' : 'all')} aria-label="全屏放大热力图">
          <Maximize2 size={14} aria-hidden />原图
        </button>
      </div>
      {!rows.length && <p role="status" className="py-6 text-sm text-token-secondary">这个时段没有报错或过慢的接口</p>}
      {(expanded ? rows : rows.slice(0, preview)).map(row => (
        <Endpoint key={row.leaf.target} row={row} showGroup onSelect={onSelect} />
      ))}
      {rows.length > preview && !expanded && (
        <button type="button" className="min-h-11 w-full text-[13px] font-semibold text-token-primary" onClick={() => setExpanded(true)}>
          查看全部 {rows.length} 项
        </button>
      )}
    </div>
  );
}
