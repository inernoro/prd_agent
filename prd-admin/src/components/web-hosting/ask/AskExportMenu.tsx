import { useEffect, useState, type CSSProperties } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Download } from 'lucide-react';
import { toast } from '@/lib/toast';
import type { AskExportFormat } from './askChatExport';
import type { AskMessage } from './askTypes';

const formats = [
  { value: 'html', label: 'HTML (.html)' },
  { value: 'md', label: 'Markdown (.md)' },
] as const;

export function AskExportMenu({ title, messages, busy, buttonStyle }: {
  title: string;
  messages: AskMessage[];
  busy: boolean;
  buttonStyle?: CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  useEffect(() => {
    if (!open) return;
    // 提问坞也监听 Escape，菜单打开时先收起菜单。
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape, true);
    return () => window.removeEventListener('keydown', closeOnEscape, true);
  }, [open]);
  const download = async (format: AskExportFormat) => {
    setExporting(true);
    try {
      const { downloadAskChat } = await import('./askChatExport');
      downloadAskChat(title, messages, format);
    } catch {
      toast.error('聊天记录下载失败，请重试');
    } finally {
      setExporting(false);
    }
  };
  return <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
    <DropdownMenu.Trigger aria-label="导出聊天记录" title="导出聊天记录"
      disabled={busy || exporting || !messages.some((message) => message.content.trim())}
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-token-muted hover-bg-soft disabled:opacity-40"
      style={buttonStyle}>
      <Download size={14} aria-hidden="true" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content aria-label="导出聊天记录" align="end" sideOffset={6} collisionPadding={8}
        className="z-[10100] min-w-36 rounded-lg border border-token-default bg-[var(--bg-elevated)] p-1 text-xs text-token-primary shadow-lg">
        {formats.map(({ value, label }) => <DropdownMenu.Item key={value} onSelect={() => void download(value)}
          className="cursor-pointer rounded px-2.5 py-2 outline-none data-[highlighted]:bg-[var(--bg-tertiary)]">{label}</DropdownMenu.Item>)}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}
