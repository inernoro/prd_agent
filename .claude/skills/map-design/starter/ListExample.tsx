import { useMemo, useState } from 'react';
import { FileSearch, Plus } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { EmptyState, ListRow, SearchField } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { SegmentPills } from '@/components/design/SegmentPills';
import { KIND_LABELS, SAMPLES, STATE_LABELS, type Sample } from './demo-data';

const KINDS = [{ value: 'all', label: '全部' }, ...Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }))];
const STATE_VARIANT: Record<Sample['state'], 'success' | 'warning' | 'danger'> = { done: 'success', running: 'warning', failed: 'danger' };

/** 列表页：一行页头、一行筛选，列表直接铺在页面上 */
export function ListExample() {
  const [tab, setTab] = useState('mine');
  const [kind, setKind] = useState('all');
  const [keyword, setKeyword] = useState('');
  const rows = useMemo(() => SAMPLES.filter((row) => (kind === 'all' || row.kind === kind) && row.title.includes(keyword.trim())), [kind, keyword]);

  return (
    <div data-page="list" className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="资料"
        tabs={[{ key: 'mine', label: '我的' }, { key: 'team', label: '团队' }]}
        activeTab={tab}
        onTabChange={setTab}
        actions={<Button size="sm" variant="primary"><Plus size={14} />新建资料</Button>}
      />
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <SearchField value={keyword} onChange={setKeyword} placeholder="搜索标题" />
        <SegmentPills ariaLabel="类型" options={KINDS} value={kind} onChange={setKind} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
        {rows.map((row) => (
          <ListRow
            key={row.id}
            title={row.title}
            meta={[KIND_LABELS[row.kind], row.owner, row.updated]}
            trailing={<><span className="tabular-nums text-token-muted">{row.count} 条</span><Badge variant={STATE_VARIANT[row.state]}>{STATE_LABELS[row.state]}</Badge></>}
            onClick={() => undefined}
          />
        ))}
        {rows.length === 0 && (
          <EmptyState icon={<FileSearch size={28} />} title="没有找到资料" description="换个关键词，或查看全部类型。"
            action={<Button size="sm" onClick={() => { setKeyword(''); setKind('all'); }}>查看全部</Button>} />
        )}
      </div>
    </div>
  );
}
