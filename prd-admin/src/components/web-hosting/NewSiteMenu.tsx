import { useRef, useState } from 'react';
import { ChevronDown, FileText, Plus, Settings2, Sparkles, Upload } from 'lucide-react';
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu';

const MENU_WIDTH = 208;

/**
 * 网页资产库顶栏唯一的主按钮「新建」。
 *
 * 2026-12-07 起，生成、上传、按模版新建文档和生成设置收进同一个菜单：原来四个按钮四种样式，
 * 看不出主次。右侧快捷面板的「上传并分享」仍是一下直达的上传入口。
 */
export default function NewSiteMenu({ onGenerate, onUpload, onNewDocument, onOpenSettings }: {
  onGenerate: () => void;
  onUpload: () => void;
  onNewDocument: () => void;
  onOpenSettings: () => void;
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const items: ContextMenuItem[] = [
    { key: 'generate', label: 'AI 生成网页或视频', icon: <Sparkles size={14} />, onClick: onGenerate, dataTourId: 'webpages-generate-primary' },
    { key: 'upload', label: '上传网页', icon: <Upload size={14} />, onClick: onUpload, dataTourId: 'webpages-upload-primary' },
    { key: 'document', label: '按模版新建文档', icon: <FileText size={14} />, onClick: onNewDocument },
    { key: 'divider', label: '', divider: true },
    { key: 'settings', label: '生成设置', icon: <Settings2 size={14} />, onClick: onOpenSettings, dataTourId: 'webpages-generate-settings' },
  ];
  return <>
    <button ref={anchorRef} type="button" data-tour-id="webpages-new-menu" aria-haspopup="menu" aria-expanded={!!point}
      title="生成、上传网页或按模版新建文档"
      onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        setPoint(current => current ? null : { x: Math.max(8, rect.right - MENU_WIDTH), y: rect.bottom + 4 });
      }}
      className="inline-flex h-[34px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md pl-3 pr-2.5 text-[13px] font-semibold transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset"
      style={{ background: 'var(--accent-primary)', color: 'var(--accent-on-primary)' }}>
      <Plus size={15} />新建<ChevronDown size={14} aria-hidden="true" />
    </button>
    {point && <ContextMenu items={items} x={point.x} y={point.y} anchorRef={anchorRef} minWidth={MENU_WIDTH}
      label="新建" className="web-hosting-card-menu" onClose={() => setPoint(null)} />}
  </>;
}
