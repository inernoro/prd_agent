import { PageHeader } from '@/components/design/PageHeader';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { Button } from '@/components/design/Button';
import { useState, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ClipboardCheck, Upload, FileText, AlertCircle } from 'lucide-react';
import { uploadAttachment } from '@/services/real/aiToolbox';
import { createReviewSubmission } from '@/services';
import type { ReviewResendMode } from '@/services/real/reviewAgent';
import { EmergencePlanPage } from './EmergencePlanPage';

const REVIEW_DIMENSIONS: [string, number][] = [
  ['文档规范完整性', 20], ['内在自洽性', 20], ['问题陈述质量', 15], ['用户价值清晰度', 15],
  ['实现思路可行性', 15], ['需求可测试性', 10], ['表达规范性', 5],
];

/** 带着涌现的编号进来，直接看排好的方案；不带编号照旧上传文件 */
export function ReviewAgentSubmitPage() {
  const [params] = useSearchParams();
  const workId = params.get('emergenceWork'), submissionId = params.get('again'), mode = params.get('mode') as ReviewResendMode | null;
  if (workId) return <EmergencePlanPage key={workId} workId={workId} again={submissionId && mode ? { submissionId, mode } : undefined} />;
  return <UploadPlanPage />;
}

function UploadPlanPage() {
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!f.name.endsWith('.md') && f.type !== 'text/markdown' && f.type !== 'text/plain') {
      setError('请上传 .md 格式的 Markdown 文件');
      return;
    }
    setError(null);
    setFile(f);
    // 自动填充标题（去掉扩展名）
    if (!title) {
      setTitle(f.name.replace(/\.md$/i, ''));
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f) {
      const fakeEvent = { target: { files: [f] } } as unknown as React.ChangeEvent<HTMLInputElement>;
      handleFileChange(fakeEvent);
    }
  }

  async function handleSubmit() {
    if (!title.trim()) { setError('请填写方案标题'); return; }
    if (!file) { setError('请上传方案文件'); return; }

    setError(null);
    setUploading(true);

    try {
      const uploadRes = await uploadAttachment(file);
      if (!uploadRes.success) {
        setError(uploadRes.error?.message ?? '文件上传失败');
        setUploading(false);
        return;
      }

      setUploading(false);
      setSubmitting(true);

      const submitRes = await createReviewSubmission(title.trim(), uploadRes.data!.attachmentId);
      if (!submitRes.success) {
        setError(submitRes.error?.message ?? '提交失败');
        setSubmitting(false);
        return;
      }

      const submissionId = submitRes.data!.submission.id;
      // replace：提交表单完成使命后不留在 history，返回时直接回到进入提交页前的页面
      navigate(`/review-agent/submissions/${submissionId}`, { replace: true });
    } catch {
      setError('提交过程发生错误，请重试');
      setUploading(false);
      setSubmitting(false);
    }
  }

  const isLoading = uploading || submitting;
  const loadingText = uploading ? '正在上传文件...' : submitting ? '正在创建评审任务...' : '';

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader title="提交方案评审" onBack={() => navigate('/review-agent')} backLabel="返回产品评审" />
      <div className="flex min-h-0 flex-1 flex-col gap-x-10 gap-y-6 overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_300px]" style={{ overscrollBehavior: 'contain' }}>
        <div className="flex min-w-0 shrink-0 flex-col gap-5 lg:min-h-0">
          <label className="flex flex-col gap-2 text-[13px] text-token-secondary">
            方案标题
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="例如：用户反馈模块 v2.0"
              disabled={isLoading}
              className="toolbar-fill h-10 px-3 text-[14px] text-token-primary"
            />
          </label>
          <div className="flex min-h-[168px] md:min-h-[220px] flex-1 flex-col gap-2 text-[13px] text-token-secondary">
            方案文件
            <button
              type="button"
              disabled={isLoading}
              onClick={() => fileInputRef.current?.click()}
              onDragOver={e => e.preventDefault()}
              onDrop={handleDrop}
              className="flex flex-1 cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-token-default text-center hover-bg-soft"
            >
              {file ? <FileText size={26} className="text-token-secondary" /> : <Upload size={26} className="text-token-muted" />}
              <span className="max-w-full break-all px-2 text-[14px] font-medium text-token-primary">{file ? file.name : '拖到这里，或点击选择'}</span>
              <span className="text-[12px] text-token-muted">{file ? `${(file.size / 1024).toFixed(1)} KB，点击可换一份` : '.md 文件，不超过 20MB'}</span>
            </button>
            <input ref={fileInputRef} type="file" accept=".md,text/markdown" className="hidden" onChange={handleFileChange} />
          </div>
          {error && <p role="alert" className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--semantic-danger-text)' }}><AlertCircle size={14} />{error}</p>}
          <div className="flex items-center gap-2 pb-2">
            <Button variant="primary" size="sm" className="h-9 px-5" onClick={handleSubmit} disabled={isLoading || !file || !title.trim()}>
              {isLoading ? <MapSpinner size={14} /> : <ClipboardCheck size={14} />}{isLoading ? loadingText : '提交评审'}
            </Button>
            <Button variant="ghost" size="sm" className="h-9" onClick={() => navigate('/review-agent')} disabled={isLoading}>取消</Button>
          </div>
        </div>
        <aside>
          <h2 className="text-[14px] font-semibold text-token-primary">评分维度</h2>
          <p className="mt-1 text-[12px] text-token-muted">满分 100，80 分通过</p>
          <dl className="mt-3 flex flex-col text-[13px]">
            {REVIEW_DIMENSIONS.map(([name, score]) => (
              <div key={name} className="flex items-center justify-between py-2" style={{ boxShadow: 'inset 0 -1px 0 var(--border-faint)' }}>
                <dt className="text-token-secondary">{name}</dt><dd className="tabular-nums text-token-primary">{score}</dd>
              </div>
            ))}
          </dl>
        </aside>
      </div>
    </div>
  );
}
