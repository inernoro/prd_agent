import { useState, type Dispatch, type SetStateAction } from 'react';
import { Check, Copy, FileText, Mic, MicOff } from 'lucide-react';
import { AiComposer, type AiComposerProps } from '@/components/design/AiComposer';
import { AiAnswer } from '@/components/streaming/AiAnswer';
import { AiPending } from '@/components/streaming/AiPending';
import { copyToClipboard } from '@/lib/clipboard';
import { toast } from '@/lib/toast';
import { AttachmentChips, AttachmentUploadButton, type AssistantAttachment } from './AssistantAttachments';

export function UserRow({ text, avatar, files }: { text: string; avatar?: string; files?: string[] }) {
  return <div className="flex items-start gap-2 justify-end">
    <div className="ai-question">
      {files?.map((name, index) => (
        <div key={index} className="flex items-center gap-1 text-xs text-token-secondary mb-1">
          <FileText size={14} className="shrink-0" /> {name}
        </div>
      ))}
      {text}
    </div>
    {avatar && <img src={avatar} alt="" referrerPolicy="no-referrer" className="w-7 h-7 rounded-full object-cover shrink-0 mt-0.5" />}
  </div>;
}

export function AiRow({ text, streaming = false, phase }: { text: string; streaming?: boolean; phase?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!await copyToClipboard(text)) { toast.error('未能复制，请选中文字复制'); return; }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };
  return <div className="min-w-0">
    {streaming && !text ? <AiPending label={phase || '正在分析'} /> : <AiAnswer text={text} streaming={streaming} />}
    {!streaming && text && (
      <button type="button" onClick={() => void copy()} className="inline-flex items-center gap-1 text-xs min-h-8 text-token-secondary hover:text-token-primary"
        title="复制内容">
        {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? '已复制' : '复制'}
      </button>
    )}
  </div>;
}

type AssistantComposerProps = Pick<AiComposerProps, 'value' | 'onChange' | 'onSubmit' | 'onStop' | 'busy' | 'inputRef'> & {
  extractUrl: string;
  files: AssistantAttachment[];
  setFiles: Dispatch<SetStateAction<AssistantAttachment[]>>;
  uploading: boolean;
  onUploadChange: (busy: boolean) => void;
  speech: { supported: boolean; listening: boolean };
  onToggleVoice: () => void;
};

/** 项目助手和产品助手只传各自的附件地址与任务操作。 */
export function AssistantComposer({ files, setFiles, extractUrl, speech, onToggleVoice, uploading,
  onUploadChange, ...props }: AssistantComposerProps) {
  const voiceLabel = speech.listening ? '停止语音输入' : '语音输入';
  return <AiComposer {...props} disabled={!props.value.trim() || uploading}
    placeholder={speech.listening ? '正在聆听…' : '输入问题或描述要做的事'} stopLabel="停止接收"
    context={<div className="ai-composer-context">
      <AttachmentChips items={files} onRemove={(i) => setFiles((p) => p.filter((_, idx) => idx !== i))} />
      {uploading && <AiPending label="正在读取附件" />}
    </div>}
    leading={<AttachmentUploadButton extractUrl={extractUrl} attachments={files}
      onAdd={(f) => setFiles((p) => [...p, f])} onUploadChange={onUploadChange} disabled={props.busy} />}
    trailing={speech.supported && (
      <button type="button" onClick={onToggleVoice} className="ai-tool" title={voiceLabel}
        aria-label={voiceLabel} aria-pressed={speech.listening}>
        {speech.listening ? <MicOff size={17} className="text-[color:var(--accent-fg-danger)]" /> : <Mic size={17} />}
      </button>
    )} />;
}
