import { SidebarResizeHandle } from '@/components/ui/SidebarResizeHandle';
import { usePreferredReaderWidth } from '../../context-ask/ReaderSidebar';
import { clampAskWidth } from './askDockGeometry';
import './askDock.css';

export function useAskWidth() {
  const [preferred, set] = usePreferredReaderWidth();
  return [preferred ?? 480, set] as const;
}

export function AskResizeHandle({ width, viewportWidth, onWidth, onReset }: {
  width: number; viewportWidth: number; onWidth: (width: number) => void; onReset?: () => void;
}) {
  return <SidebarResizeHandle className="ask-resize-handle" label="调整提问侧栏宽度"
    minWidth={clampAskWidth(320, viewportWidth)} maxWidth={clampAskWidth(960, viewportWidth)}
    width={width} setWidth={onWidth} reset={onReset ?? (() => onWidth(clampAskWidth(480, viewportWidth)))} />;
}
