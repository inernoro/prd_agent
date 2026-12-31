import { AiComposer } from '@/components/design/AiComposer';
import { AiPending } from '@/components/streaming/AiPending';

export function RecordingAskComposer({
  value,
  onChange,
  onSend,
  onStop,
  sending = false,
  onOpenMultiTurn,
  pinned = false,
}: {
  value: string;
  onChange: (next: string) => void;
  onSend: () => void;
  onStop?: () => void;
  sending?: boolean;
  /** 打开多轮问答（旁路入口）；不传就不渲染 */
  onOpenMultiTurn?: () => void;
  /** 贴底形态（稿面 B4）：加一条上分隔线，与上方对话区切开 */
  pinned?: boolean;
}) {
  return (
    <div
      className={pinned ? 'w-full px-4 pb-4 pt-3' : 'w-full'}
      style={pinned ? { background: 'var(--bg-card)', borderTop: '1px solid var(--border-faint)' } : undefined}
    >
      <AiComposer value={value} onChange={onChange} label="问这场录音" placeholder="例如：客户怎么看报价？"
        sendLabel="发送问题" disabled={!value.trim()} onSubmit={onSend} onStop={onStop} busy={sending} />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-token-muted">点引用时间可播放对应片段</p>
        {onOpenMultiTurn && (
          <button type="button" onClick={onOpenMultiTurn} className="min-h-9 rounded-md px-2 text-xs text-token-muted">
            打开多轮问答
          </button>
        )}
      </div>
      {sending && <AiPending label="正在核对录音时间" />}
    </div>
  );
}
