import { useShallow } from 'zustand/react/shallow';
import { useState } from 'react';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/design/Button';
import { Copy, Check, Link2, KeyRound } from 'lucide-react';
import { resolveApiUrl } from '@/services/real/apiClient';
import { createDefectShare } from '@/services';
import { useDefectStore } from '@/stores/defectStore';
import { toast } from '@/lib/toast';
import { useNavigate } from 'react-router-dom';
import { MAP_CONSOLE, defectShareTask, loadMapTaskPrompt, copyMapTask } from '@/lib/agentAccessPrompts';

export function ManualTaskCopy({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <label className="block shrink-0 text-xs text-token-secondary" role="status">
      浏览器未允许自动复制，请选中下方的完整任务手动复制。
      <textarea className="prd-field mt-1 w-full text-xs" readOnly rows={3} value={text}
        onFocus={event => event.currentTarget.select()} />
    </label>
  );
}

interface ShareDefectDialogProps {
  open: boolean;
  onClose: () => void;
  /** 单个缺陷分享时传入 */
  defectId?: string;
  /** 批量选择分享时传入 */
  defectIds?: string[];
}

export function ShareDefectDialog({ open, onClose, defectId, defectIds }: ShareDefectDialogProps) {
  const { projects } = useDefectStore(useShallow((s) => ({ projects: s.projects })));

  const [scope, setScope] = useState<'single' | 'project' | 'selected'>(
    defectId ? 'single' : defectIds?.length ? 'selected' : 'project'
  );
  const [projectId, setProjectId] = useState('');
  const [expiresInDays, setExpiresInDays] = useState(3);
  const [loading, setLoading] = useState(false);

  // Step 2: result
  const [shareUrl, setShareUrl] = useState('');
  const navigate = useNavigate();
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState<string | null>(null);

  const handleGenerate = async () => {
    const ids =
      scope === 'single' && defectId ? [defectId] :
      scope === 'selected' && defectIds ? defectIds :
      undefined;

    if (scope === 'project' && !projectId) {
      toast.error('请选择项目');
      return;
    }

    setLoading(true);
    try {
      const res = await createDefectShare({
        shareScope: scope,
        defectIds: ids,
        projectId: scope === 'project' ? projectId : undefined,
        expiresInDays,
      });
      if (res.success && res.data) {
        setManualCopy(null);
        setShareUrl(res.data.shareUrl);
      } else {
        toast.error(res.error?.message || '创建分享失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '创建分享失败');
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = async () => {
    try {
      setCopied(false);
      const fallback = await copyMapTask(loadMapTaskPrompt(defectShareTask(shareUrl)));
      setManualCopy(fallback);
      if (fallback) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '复制失败，请重试');
    }
  };


  const handleClose = () => {
    setShareUrl('');
    setManualCopy(null);
    setCopied(false);
    setLoading(false);
    onClose();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && handleClose()}
      title="分享缺陷给外部 Agent"
      content={
        !shareUrl ? (
          <div className="space-y-4 mt-2">
            {/* Scope */}
            <div>
              <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-secondary)' }}>
                分享范围
              </label>
              <div className="flex gap-2">
                {defectId && (
                  <ScopeBtn active={scope === 'single'} onClick={() => setScope('single')}>
                    当前缺陷
                  </ScopeBtn>
                )}
                <ScopeBtn active={scope === 'project'} onClick={() => setScope('project')}>
                  按项目
                </ScopeBtn>
                {defectIds && defectIds.length > 0 && (
                  <ScopeBtn active={scope === 'selected'} onClick={() => setScope('selected')}>
                    已选 ({defectIds.length})
                  </ScopeBtn>
                )}
              </div>
            </div>

            {/* Project picker */}
            {scope === 'project' && (
              <div>
                <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-secondary)' }}>
                  选择项目
                </label>
                <select
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="w-full h-9 rounded-lg px-3 text-sm bg-token-nested border border-token-subtle"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <option value="">请选择...</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </div>
            )}

            {/* Expiry */}
            <div>
              <label className="text-xs font-medium mb-1.5 block" style={{ color: 'var(--text-secondary)' }}>
                有效期
              </label>
              <div className="flex gap-2">
                {[1, 3, 7, 30].map((d) => (
                  <ScopeBtn key={d} active={expiresInDays === d} onClick={() => setExpiresInDays(d)}>
                    {d} 天
                  </ScopeBtn>
                ))}
              </div>
            </div>

            <Button variant="primary" size="md" onClick={() => handleGenerate()} disabled={loading} className="w-full">
              <Link2 size={14} />
              {loading ? '生成中...' : '生成分享链接'}
            </Button>

          </div>
        ) : (
          <div className="space-y-3 mt-2">
            <div
              className="flex items-center gap-2 p-3 rounded-lg"
              style={{ background: 'rgba(120, 220, 180, 0.1)', border: '1px solid rgba(120, 220, 180, 0.25)' }}
            >
              <Check size={16} style={{ color: 'var(--accent-fg-success)' }} />
              <span className="text-sm" style={{ color: 'var(--accent-fg-success)' }}>分享链接已生成</span>
            </div>

            <div className="flex items-center gap-2">
              <input
                readOnly
                value={new URL(resolveApiUrl(shareUrl), window.location.origin).href}
                className="flex-1 h-9 rounded-lg px-3 text-sm bg-token-nested border border-token-subtle"
                style={{ color: 'var(--text-primary)' }}
              />
              <Button variant="secondary" size="sm" onClick={handleCopy}>
                {copied ? <Check size={14} /> : <Copy size={14} />}复制 MAP 任务
              </Button>
            </div>

            <ManualTaskCopy text={manualCopy} />
            <p className="text-xs text-token-muted">把任务发给已接入 MAP 的智能体。临时协作可在接入台创建仅限缺陷分享的客户端。</p>
            <Button variant="secondary" size="md" onClick={() => {
              handleClose();
              navigate(MAP_CONSOLE + '?connect=share', { state: { shareUrl } });
            }} className="w-full">
              <KeyRound size={14} />前往接入台授权 1 天
            </Button>

            <Button variant="secondary" size="md" onClick={handleClose} className="w-full">
              关闭
            </Button>
          </div>
        )
      }
    />
  );
}

function ScopeBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="h-8 px-3 rounded-lg text-xs font-medium transition-all"
      style={{
        background: active ? 'var(--nested-block-bg)' : 'var(--nested-block-bg)',
        border: `1px solid ${active ? 'var(--border-subtle)' : 'var(--border-subtle)'}`,
        color: active ? 'var(--text-primary)' : 'var(--text-muted)',
      }}
    >
      {children}
    </button>
  );
}
