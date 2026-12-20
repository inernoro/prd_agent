import { useState } from 'react';
import { Plus } from 'lucide-react';
import { usePrReviewStore } from './usePrReviewStore';
import { MapSpinner } from '@/components/ui/VideoLoader';

/**
 * 添加 PR 表单：粘贴 URL → 同步拉取。
 * 仅在已连接 GitHub 时显示。
 */
export function AddPrForm({ onAdded }: { onAdded?: () => void }) {
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const addItem = usePrReviewStore((s) => s.addItem);
  const authStatus = usePrReviewStore((s) => s.authStatus);

  if (!authStatus?.connected) return null;

  const handleSubmit = async () => {
    if (!url.trim() || submitting) return;
    setSubmitting(true);
    const ok = await addItem(url.trim(), note.trim() || undefined);
    setSubmitting(false);
    if (ok) {
      setUrl('');
      setNote('');
      onAdded?.();
    }
  };

  return (
    <div>
      <h2 className="mb-3 max-md:sr-only text-[14px] font-semibold text-token-primary">添加 PR</h2>
      <div className="space-y-3">
        <input
          type="url"
          aria-label="GitHub PR 链接"
          autoCapitalize="none"
          spellCheck={false}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder="https://github.com/owner/repo/pull/123"
          disabled={submitting}
          data-tour-id="pr-review-url-input"
          className="toolbar-fill h-11 md:h-9 w-full px-3 text-base md:text-[13px] text-token-primary"
        />
        <input
          type="text"
          aria-label="备注（可选）"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="备注（可选）"
          disabled={submitting}
          className="toolbar-fill h-11 md:h-9 w-full px-3 text-base md:text-[13px] text-token-primary"
        />
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={submitting || !url.trim()}
          data-tour-id="pr-review-submit"
          className="w-full max-md:min-h-11 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg button-primary font-semibold text-sm disabled:opacity-40 disabled:cursor-not-allowed transition"
        >
          {submitting ? <MapSpinner size={16} /> : <Plus size={16} />}
          {submitting ? '提交中...' : '添加并同步'}
        </button>
      </div>
    </div>
  );
}
