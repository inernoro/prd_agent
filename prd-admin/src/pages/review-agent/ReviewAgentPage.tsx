import { SegmentPills } from '@/components/design/SegmentPills';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { ToolbarPopover } from '@/components/design/ToolbarPopover';
import { PageHeader } from '@/components/design/PageHeader';
import { EmptyState, ListRow, Pager, SearchField } from '@/components/design/ListPage';
import { Button } from '@/components/design/Button';
import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClipboardCheck, Plus, CheckCircle, XCircle, Clock, Users, Settings2, Bell, ListOrdered } from 'lucide-react';
import { MapSpinner, MapSectionLoader } from '@/components/ui/VideoLoader';
import { getMyReviewSubmissions } from '@/services';
import { useAuthStore } from '@/stores/authStore';
import type { ReviewSubmission } from '@/services';
import { ReviewAgentDimensionsModal } from './ReviewAgentDimensionsModal';
import { ReviewAgentWebhookModal } from './ReviewAgentWebhookModal';

function getStatusDisplay(item: ReviewSubmission): { label: string; color: string; icon: React.ReactNode } {
  if (item.status === 'Done') {
    if (item.isPassed === false) return { label: '未通过', color: 'text-[color:var(--accent-fg-warning)]', icon: <XCircle className="w-3.5 h-3.5" /> };
    return { label: '已通过', color: 'text-emerald-400/80', icon: <CheckCircle className="w-3.5 h-3.5" /> };
  }
  if (item.status === 'Error') return { label: '失败', color: 'text-red-400/80', icon: <XCircle className="w-3.5 h-3.5" /> };
  if (item.status === 'Running') return { label: '评审中', color: 'text-blue-400/80', icon: <MapSpinner size={14} /> };
  return { label: '等待评审', color: 'text-[color:var(--accent-fg-amber)]', icon: <Clock className="w-3.5 h-3.5" /> };
}

type FilterTab = 'all' | 'passed' | 'notPassed' | 'error';

const FILTER_TABS: { key: FilterTab; label: string }[] = [
  { key: 'all', label: '全部提交' },
  { key: 'passed', label: '已通过' },
  { key: 'notPassed', label: '未通过' },
  { key: 'error', label: '失败' },
];

const PAGE_SIZE = 50;

export function ReviewAgentPage() {
  const navigate = useNavigate();
  const permissions = useAuthStore(s => s.permissions ?? []);
  const canViewAll = permissions.includes('review-agent.view-all') || permissions.includes('super');
  const canManage = permissions.includes('review-agent.manage') || permissions.includes('super');
  const [dimsModalOpen, setDimsModalOpen] = useState(false);
  const [webhookModalOpen, setWebhookModalOpen] = useState(false);

  const [items, setItems] = useState<ReviewSubmission[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<FilterTab>('all');
  const [search, setSearch] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    const filterParam = activeTab !== 'all' ? activeTab : undefined;
    const res = await getMyReviewSubmissions(page, PAGE_SIZE, filterParam);
    if (res.success && res.data) {
      setItems(res.data.items);
      setTotal(res.data.total);
    }
    setLoading(false);
  }, [page, activeTab]);

  useEffect(() => { loadData(); }, [loadData]);

  const handleTabChange = (tab: FilterTab) => {
    setActiveTab(tab);
    setPage(1);
  };

  const filtered = search
    ? items.filter(i => i.title.toLowerCase().includes(search.toLowerCase()))
    : items;

  const totalPages = Math.ceil(total / PAGE_SIZE);

  const goSubmit = () => navigate('/review-agent/submit');
  const mobile = useIsMobile();
  const [moreOpen, setMoreOpen] = useState(false);
  const management = (
    <>
      {canManage && <Button size="sm" variant="secondary" onClick={() => { setMoreOpen(false); setWebhookModalOpen(true); }}><Bell size={14} />通知配置</Button>}
      {canManage && <Button size="sm" variant="secondary" onClick={() => { setMoreOpen(false); setDimsModalOpen(true); }}><Settings2 size={14} />维度配置</Button>}
      {canViewAll && <Button size="sm" variant="secondary" onClick={() => navigate('/review-agent/all')}><Users size={14} />全部提交</Button>}
    </>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="产品评审"
        description="上传产品方案，AI 从多个维度评审打分"
        actions={(
          <>
            <Button size="sm" variant="secondary" onClick={() => navigate('/review-agent/assessments')} title="上传 Excel 需求表，按八因子规则评估并输出优先级排序"><ListOrdered size={14} />需求评估</Button>
            {mobile && (canManage || canViewAll) ? (
              <ToolbarPopover label="更多" open={moreOpen} onOpenChange={setMoreOpen}>
                <div className="flex flex-col gap-2 [&>button]:min-h-11">{management}</div>
              </ToolbarPopover>
            ) : management}
            <Button size="sm" variant="primary" onClick={goSubmit}><Plus size={14} />提交方案</Button>
          </>
        )}
      />
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <SegmentPills ariaLabel="评审结果" options={FILTER_TABS.map(({ key, label }) => ({ value: key, label }))} value={activeTab} onChange={handleTabChange} />
        <SearchField value={search} onChange={setSearch} placeholder="搜索方案标题" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
        {loading ? <MapSectionLoader /> : filtered.length === 0 ? (
          <EmptyState
            icon={<ClipboardCheck size={28} />}
            title={activeTab === 'all' ? '还没有提交记录' : activeTab === 'passed' ? '暂无通过的记录' : activeTab === 'notPassed' ? '暂无未通过的记录' : '暂无失败的记录'}
            description={activeTab === 'all' ? '上传产品方案，AI 会先帮你找出评审时可能被问到的问题' : undefined}
            action={activeTab === 'all' ? <Button size="sm" variant="primary" onClick={goSubmit}><Plus size={14} />提交第一个方案</Button> : undefined}
          />
        ) : filtered.map(item => {
          const status = getStatusDisplay(item);
          return (
            <ListRow
              key={item.id}
              title={item.title}
              meta={[item.fileName, new Date(item.submittedAt).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })]}
              trailing={<span className={`flex items-center gap-1.5 ${status.color}`}>{status.icon}{status.label}</span>}
              onClick={() => navigate(`/review-agent/submissions/${item.id}`)}
            />
          );
        })}
        <Pager page={page} totalPages={totalPages} onChange={setPage} />
      </div>
      <ReviewAgentDimensionsModal open={dimsModalOpen} onClose={() => setDimsModalOpen(false)} />
      <ReviewAgentWebhookModal open={webhookModalOpen} onClose={() => setWebhookModalOpen(false)} />
    </div>
  );
}
