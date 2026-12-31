import type { ReactNode } from 'react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useReaderSidebar } from '@/components/context-ask/ReaderSidebar';
import { SidebarResizeHandle } from '@/components/ui/SidebarResizeHandle';

/** 内嵌在工作区右侧的 AI 窗口。手机占满可用工作区，不把左侧内容挤成细缝。 */
export function AiSidebar({ label, children, space, reserve }: {
  label: string; children: ReactNode; space?: number; reserve?: number;
}) {
  const mobile = useIsMobile();
  const size = useReaderSidebar(space, reserve);
  return <aside aria-label={label} className="flex flex-col shrink-0 min-w-0 min-h-0 bg-token-dialog text-token-primary"
    style={mobile ? { position: 'absolute', inset: 0, zIndex: 20 } :
      { position: 'relative', width: size.width, height: '100%', maxWidth: '100%' }}>
    {!mobile && <SidebarResizeHandle {...size} className="reader-resize-handle" label={`调整${label}宽度`} />}
    {children}
  </aside>;
}
