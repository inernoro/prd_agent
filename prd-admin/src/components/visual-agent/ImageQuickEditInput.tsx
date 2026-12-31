import { useState } from 'react';
import { AiComposer } from '@/components/design/AiComposer';

export type ImageQuickEditInputProps = {
  /** 提交快捷编辑 */
  onSubmit: (text: string) => void;
  /** 是否正在执行 */
  running?: boolean;
};

/**
 * 快捷编辑输入框（纯内容组件，由父级控制定位）
 */
export function ImageQuickEditInput({
  onSubmit,
  running,
}: ImageQuickEditInputProps) {
  const [text, setText] = useState('');
  const submit = () => {
    const value = text.trim();
    if (!value || running) return;
    onSubmit(value);
    setText('');
  };

  return (
    <div className="pointer-events-auto w-[340px] max-w-[86vw] rounded-[var(--radius-panel)] bg-token-dialog"
      onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      <AiComposer value={text} onChange={setText} label="快捷编辑描述" placeholder="描述要如何调整这张图"
        busy={running} busyLabel="正在修改" sendLabel="修改" disabled={!text.trim()} onSubmit={submit}
        textareaProps={{ onKeyDown: e => e.stopPropagation() }} />
    </div>
  );
}
