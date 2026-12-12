import { SegmentPills } from '@/components/design/SegmentPills';
import { PageHeader } from '@/components/design/PageHeader';
import { EmptyState, ListRow, Pager, SearchField } from '@/components/design/ListPage';
import { useSmartBack } from '@/hooks/useSmartBack';
import { useState, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { CheckCircle, XCircle, Clock, List, Trophy } from 'lucide-react';
import { MapSpinner, MapSectionLoader } from '@/components/ui/VideoLoader';
import { getAllReviewSubmissions, getReviewSubmitters } from '@/services';
import type { ReviewSubmission } from '@/services';
import { ReviewLeaderboardView } from './components/ReviewLeaderboardView';

function getStatusInfo(item: ReviewSubmission): { label: string; color: string; icon: React.ReactNode } {
  if (item.status === 'Done') {
    if (item.isPassed === false) return { label: '未通过', color: 'text-[color:var(--accent-fg-warning)]', icon: <XCircle className="w-3.5 h-3.5" /> };
    return { label: '已通过', color: 'text-emerald-400/80', icon: <CheckCircle className="w-3.5 h-3.5" /> };
  }
  if (item.status === 'Error') return { label: '失败', color: 'text-red-400/80', icon: <XCircle className="w-3.5 h-3.5" /> };
  if (item.status === 'Running') return { label: '评审中', color: 'text-blue-400/80', icon: <MapSpinner size={14} /> };
  return { label: '等待评审', color: 'text-[color:var(--accent-fg-amber)]', icon: <Clock className="w-3.5 h-3.5" /> };
}

type StatusFilter = 'all' | 'passed' | 'notPassed' | 'error';
const STATUS_TABS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'passed', label: '已通过' },
  { key: 'notPassed', label: '未通过' },
  { key: 'error', label: '失败' },
];

type ViewMode = 'list' | 'leaderboard-user';
const VIEW_TABS: { key: ViewMode; label: string; icon: React.ReactNode }[] = [
  { key: 'list', label: '列表', icon: <List className="w-3.5 h-3.5" /> },
  { key: 'leaderboard-user', label: '排行榜', icon: <Trophy className="w-3.5 h-3.5" /> },
];

interface Submitter {
  id: string;
  name: string;
}

export function ReviewAgentAllPage() {
  const navigate = useNavigate();
  // 智能返回：弹栈回真正的上一页；深链直达无历史时兜底回评审首页
  const goBack = useSmartBack('/review-agent');
  const [searchParams, setSearchParams] = useSearchParams();

  const viewParam = (searchParams.get('view') as ViewMode) || 'list';
  const view: ViewMode = VIEW_TABS.some(v => v.key === viewParam) ? viewParam : 'list';

  const setView = (next: ViewMode) => {
    const sp = new URLSearchParams(searchParams);
    if (next === 'list') sp.delete('view'); else sp.set('view', next);
    setSearchParams(sp, { replace: true });
  };

  const [items, setItems] = useState<ReviewSubmission[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [selectedSubmitterId, setSelectedSubmitterId] = useState('');
  const [submitters, setSubmitters] = useState<Submitter[]>([]);

  const pageSize = 20;

  useEffect(() => {
    getReviewSubmitters().then(res => {
      if (res.success && res.data) setSubmitters(res.data.submitters);
    });
  }, []);

  const loadData = useCallback(async () => {
    if (view !== 'list') return;
    setLoading(true);
    const filterParam = statusFilter !== 'all' ? statusFilter : undefined;
    const res = await getAllReviewSubmissions(page, pageSize, selectedSubmitterId || undefined, filterParam);
    if (res.success && res.data) {
      setItems(res.data.items);
      setTotal(res.data.total);
    }
    setLoading(false);
  }, [page, statusFilter, selectedSubmitterId, view]);

  useEffect(() => { loadData(); }, [loadData]);

  const filtered = search
    ? items.filter(i =>
        i.title.toLowerCase().includes(search.toLowerCase()) ||
        i.submitterName.toLowerCase().includes(search.toLowerCase())
      )
    : items;

  const totalPages = Math.ceil(total / pageSize);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="全部评审提交"
        onBack={goBack}
        tabs={VIEW_TABS}
        activeTab={view}
        onTabChange={(key) => setView(key as typeof view)}
      />
      {view === 'leaderboard-user' && (
        <div className="min-h-0 flex-1 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}><ReviewLeaderboardView groupBy="submitter" /></div>
      )}
      {view === 'list' && (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-3">
            <SegmentPills ariaLabel="评审状态" options={STATUS_TABS.map(({ key, label }) => ({ value: key, label }))} value={statusFilter} onChange={(key) => { setStatusFilter(key); setPage(1); }} />
            {submitters.length > 0 && (
              <select aria-label="提交人" value={selectedSubmitterId} onChange={(event) => { setSelectedSubmitterId(event.target.value); setPage(1); }} className="toolbar-fill h-[34px] px-3 text-[13px] text-token-primary">
                <option value="">全部提交人</option>
                {submitters.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
            <SearchField value={search} onChange={setSearch} placeholder="搜索方案标题或提交人" />
            <span className="ml-auto text-[12px] tabular-nums text-token-muted">共 {total} 条</span>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
            {loading ? <MapSectionLoader /> : filtered.length === 0 ? <EmptyState title="暂无提交记录" /> : filtered.map(item => {
              const status = getStatusInfo(item);
              return (
                <ListRow
                  key={item.id}
                  title={item.title}
                  meta={[item.submitterName, item.fileName, new Date(item.submittedAt).toLocaleDateString('zh-CN')]}
                  trailing={(
                    <>
                      {item.appealStatus && <span className="text-token-secondary">{item.appealStatus === 'Pending' ? '申诉中' : item.appealStatus === 'Approved' ? '申诉成功' : '申诉驳回'}</span>}
                      <span className={`flex items-center gap-1.5 ${status.color}`}>{status.icon}{status.label}</span>
                    </>
                  )}
                  onClick={() => navigate(`/review-agent/submissions/${item.id}`)}
                />
              );
            })}
            <Pager page={page} totalPages={totalPages} onChange={setPage} />
          </div>
        </>
      )}
    </div>
  );
}
