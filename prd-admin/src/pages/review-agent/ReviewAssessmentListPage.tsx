import { PageHeader } from '@/components/design/PageHeader';
import { EmptyState, ListRow, Pager } from '@/components/design/ListPage';
import { Button } from '@/components/design/Button';
import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Upload, CheckCircle, XCircle, Clock, FileSpreadsheet } from 'lucide-react';
import { MapSpinner, MapSectionLoader } from '@/components/ui/VideoLoader';
import { listAssessments, createAssessment } from '@/services';
import type { RequirementAssessmentRun } from '@/services';

const PAGE_SIZE = 20;

function getStatusDisplay(run: RequirementAssessmentRun): { label: string; color: string; icon: React.ReactNode } {
  switch (run.status) {
    case 'Done':
      return { label: '已完成', color: 'text-emerald-400/80', icon: <CheckCircle className="w-3.5 h-3.5" /> };
    case 'Error':
      return { label: '失败', color: 'text-red-400/80', icon: <XCircle className="w-3.5 h-3.5" /> };
    case 'Running':
      return { label: '评估中', color: 'text-blue-400/80', icon: <MapSpinner size={14} /> };
    case 'Queued':
      return { label: '等待评估', color: 'text-[color:var(--accent-fg-amber)]', icon: <Clock className="w-3.5 h-3.5" /> };
    default:
      return { label: '待评估', color: 'text-[color:var(--accent-fg-blue)]', icon: <FileSpreadsheet className="w-3.5 h-3.5" /> };
  }
}

export function ReviewAssessmentListPage() {
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [items, setItems] = useState<RequirementAssessmentRun[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    const res = await listAssessments(page, PAGE_SIZE);
    if (res.success && res.data) {
      setItems(res.data.items);
      setTotal(res.data.total);
    }
    if (!silent) setLoading(false);
  }, [page]);

  useEffect(() => { loadData(); }, [loadData]);

  // 有进行中的任务时静默自动刷新列表，状态变化无需手动刷新
  const hasActive = items.some(i => i.status === 'Queued' || i.status === 'Running' || i.status === 'Draft');
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(() => { void loadData(true); }, 8000);
    return () => clearInterval(timer);
  }, [hasActive, loadData]);

  const handleFile = async (file: File | undefined) => {
    if (!file || uploading) return;
    const ext = file.name.toLowerCase();
    if (!ext.endsWith('.xls') && !ext.endsWith('.xlsx')) {
      setUploadError('仅支持 .xls / .xlsx 格式的需求表');
      return;
    }
    setUploading(true);
    setUploadError(null);
    const res = await createAssessment(file);
    setUploading(false);
    if (res.success && res.data) {
      navigate(`/review-agent/assessments/${res.data.run.id}`);
    } else {
      setUploadError(res.error?.message ?? '上传解析失败，请重试');
    }
  };

  const totalPages = Math.ceil(total / PAGE_SIZE);

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4"
      onDragOver={e => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={e => { e.preventDefault(); setDragOver(false); handleFile(e.dataTransfer.files?.[0]); }}
    >
      <PageHeader
        title="需求评估"
        onBack={() => navigate('/review-agent')}
        backLabel="返回产品评审"
        description="上传 Excel 需求表，AI 按八因子规则评估并给出优先级排序"
        actions={(
          <Button size="sm" variant="primary" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
            {uploading ? <MapSpinner size={14} /> : <Upload size={14} />}{uploading ? '正在解析...' : '上传需求表'}
          </Button>
        )}
      />
      <input ref={fileInputRef} type="file" accept=".xls,.xlsx" className="hidden" onChange={e => { handleFile(e.target.files?.[0]); e.target.value = ''; }} />
      {uploadError && <p role="alert" className="shrink-0 text-[13px]" style={{ color: 'var(--semantic-danger-text)' }}>{uploadError}</p>}
      <div className={`flex min-h-0 flex-1 flex-col overflow-y-auto rounded-xl transition-colors ${dragOver ? 'bg-token-nested' : ''}`} style={{ overscrollBehavior: 'contain' }}>
        {loading ? <MapSectionLoader /> : items.length === 0 ? (
          <EmptyState
            icon={<FileSpreadsheet size={28} />}
            title="把需求表拖到这里"
            description="支持 .xls 和 .xlsx，上传后自动评估。表里有需求名称和详细描述就能用；反馈客户、次数、客户等级、期望时间越全，依据越充分。"
            action={<Button size="sm" variant="primary" disabled={uploading} onClick={() => fileInputRef.current?.click()}><Upload size={14} />选择文件</Button>}
          />
        ) : items.map(run => {
          const status = getStatusDisplay(run);
          return (
            <ListRow
              key={run.id}
              title={run.title}
              meta={[run.fileName, run.itemCount > 0 ? `${run.itemCount} 条需求` : `${run.totalRowCount} 行数据`, new Date(run.createdAt).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })]}
              trailing={(
                <>
                  {run.status === 'Running' && run.itemCount > 0 && <span className="tabular-nums text-token-muted">{run.scoredCount}/{run.itemCount}</span>}
                  <span className={`flex items-center gap-1.5 ${status.color}`}>{status.icon}{status.label}</span>
                </>
              )}
              onClick={() => navigate(`/review-agent/assessments/${run.id}`)}
            />
          );
        })}
        <Pager page={page} totalPages={totalPages} onChange={setPage} />
      </div>
    </div>
  );
}
