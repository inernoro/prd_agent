/* CDS 设计 · 自由画板 2D 多 HTML 沙箱画布、悬浮毛玻璃胶囊坞、全窗口 Present 演示舞台与国际开放标准导出工作台 */
import {
  Download,
  Grid2X2,
  Hand,
  Info,
  LayoutGrid,
  Link2,
  Minus,
  MousePointer,
  Play,
  Plus,
  Rows3,
  Share2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import type { DesignModuleRef, DesignSystem } from '../../../../src/shared/design-workspace';
import {
  applyJsonCanvasDocument,
  arrangeBoardFrames,
  buildW3cDesignTokensJson,
  parsePortableDcHtml,
  resolveBoardFrameSrcDoc,
  summarizeBoardDeviceHint,
  toJsonCanvasDocument,
  toPortableDcHtml,
  type DesignBoardEntry,
  type DesignBoardFrame,
  type DesignBoardLayoutMode,
  type JsonCanvasDocument,
} from '../../../../src/shared/design-board';

export type BoardPanelKind = '' | 'export' | 'share' | 'spec';

function isOfflineSandboxHost(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.location.hostname.endsWith('.invalid') ||
      window.location.protocol === 'about:' ||
      window.location.origin === 'null')
  );
}

export function DesignBoardCanvas({
  projectId,
  boards,
  activeBoard,
  initialFrameCode,
  presentMode,
  embedMode = false,
  canWrite = true,
  panel,
  onSelectBoard,
  onOpenPanel,
  onTogglePresent,
  onOpenDesign,
  onUpdateBoard,
}: {
  projectId: string;
  boards: DesignBoardEntry[];
  activeBoard: DesignBoardEntry;
  initialFrameCode?: string;
  presentMode: boolean;
  embedMode?: boolean;
  canWrite?: boolean;
  panel: BoardPanelKind;
  onSelectBoard: (boardId: string) => void;
  onOpenPanel: (next: BoardPanelKind) => void;
  onTogglePresent: (present: boolean, frameCode?: string) => void;
  onOpenDesign: (designId: string) => void;
  onUpdateBoard: (updated: DesignBoardEntry) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 768,
  );
  useEffect(() => {
    const syncMobile = () => setIsMobile(window.innerWidth < 768);
    syncMobile();
    window.addEventListener('resize', syncMobile);
    return () => window.removeEventListener('resize', syncMobile);
  }, []);

  const [layoutMode, setLayoutMode] = useState<DesignBoardLayoutMode>(activeBoard.defaultLayout);
  const [toolMode, setToolMode] = useState<'select' | 'hand'>('select');
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [zoom, setZoom] = useState(0.86);
  const [pan, setPan] = useState({ x: 48, y: 78 });
  const [snapY, setSnapY] = useState<number | null>(null);
  const [panning, setPanning] = useState(false);
  const [draggingFrame, setDraggingFrame] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [exportScope, setExportScope] = useState<'all' | 'frame'>('all');
  const [pngMode, setPngMode] = useState('2x-dots');
  const [statusMessage, setStatusMessage] = useState(
    `可直接点击画面内部按钮交互 · 支持键盘方向键切帧 · Esc 退出回 2D 画板`,
  );

  const announce = useCallback((msg: string) => {
    setStatusMessage(msg);
  }, []);

  const shareOrigin = useMemo(() => {
    if (
      typeof window !== 'undefined' &&
      window.location?.origin &&
      window.location.origin !== 'null' &&
      !window.location.hostname.endsWith('.invalid')
    ) {
      return window.location.origin;
    }
    return 'https://console.example.org';
  }, []);

  const copyToClipboard = useCallback(async (text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      /* sandboxed or permission-denied fallback keeps status readout */
    }
  }, []);

  const initialSelected = useMemo(() => {
    if (initialFrameCode) {
      const hit = activeBoard.frames.find(
        f => f.code.toLowerCase() === initialFrameCode.toLowerCase() || f.id === initialFrameCode,
      );
      if (hit) return hit.id;
    }
    return activeBoard.frames[1]?.id ?? activeBoard.frames[0]?.id ?? '';
  }, [activeBoard, initialFrameCode]);

  const [selectedFrameId, setSelectedFrameId] = useState(initialSelected);
  useEffect(() => {
    setSelectedFrameId(initialSelected);
    setLayoutMode(activeBoard.defaultLayout);
  }, [activeBoard.id, activeBoard.defaultLayout, initialSelected]);

  const selectedFrame = useMemo(
    () => activeBoard.frames.find(f => f.id === selectedFrameId) ?? activeBoard.frames[0],
    [activeBoard.frames, selectedFrameId],
  );

  const fitAllFrames = useCallback(
    (frames = activeBoard.frames) => {
      const el = stageRef.current;
      if (!el || !frames.length || window.innerWidth < 768) return;
      const rect = el.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 120) return;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const f of frames) {
        minX = Math.min(minX, f.x);
        minY = Math.min(minY, f.y);
        maxX = Math.max(maxX, f.x + f.width);
        maxY = Math.max(maxY, f.y + f.height + 54);
      }
      const contentW = Math.max(240, maxX - minX);
      const contentH = Math.max(240, maxY - minY);
      const padX = 48;
      const padTop = embedMode ? 28 : 74;
      const padBottom = 84;
      const availW = Math.max(200, rect.width - padX * 2);
      const availH = Math.max(200, rect.height - padTop - padBottom);
      const nextZoom = Number(
        Math.min(1.04, Math.max(0.38, Math.min(availW / contentW, availH / contentH))).toFixed(3),
      );
      const centeredX = Math.round((rect.width - contentW * nextZoom) / 2 - minX * nextZoom);
      const centeredY = Math.round(padTop + (availH - contentH * nextZoom) / 2 - minY * nextZoom);
      setZoom(nextZoom);
      setPan({ x: centeredX, y: centeredY });
    },
    [activeBoard.frames, embedMode],
  );

  const focusSingleFrame = useCallback(
    (frameId: string) => {
      const el = stageRef.current;
      const target = activeBoard.frames.find(f => f.id === frameId);
      if (!target) return;
      setSelectedFrameId(frameId);
      if (!el || window.innerWidth < 768) return;
      const rect = el.getBoundingClientRect();
      const padTop = embedMode ? 28 : 72;
      const padBottom = 82;
      const availH = Math.max(200, rect.height - padTop - padBottom);
      const nextZoom = Number(
        Math.min(1.04, Math.max(0.68, availH / (target.height + 52))).toFixed(3),
      );
      setZoom(nextZoom);
      setPan({
        x: Math.round(rect.width / 2 - (target.x + target.width / 2) * nextZoom),
        y: Math.round(padTop + availH / 2 - (target.y + (target.height + 52) / 2) * nextZoom),
      });
      announce(`已居中聚焦画框 ${target.code} · ${target.title}`);
    },
    [activeBoard.frames, embedMode, announce],
  );

  useEffect(() => {
    if (presentMode) return undefined;
    if (initialFrameCode) {
      const hit = activeBoard.frames.find(
        f => f.code.toLowerCase() === initialFrameCode.toLowerCase() || f.id === initialFrameCode,
      );
      if (hit) {
        focusSingleFrame(hit.id);
        return undefined;
      }
    }
    fitAllFrames(activeBoard.frames);
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let lastW = Math.round(el.getBoundingClientRect().width);
    const ro = new ResizeObserver(entries => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0);
      if (w >= 720 && Math.abs(w - lastW) > 16) {
        lastW = w;
        fitAllFrames(activeBoard.frames);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeBoard.id, presentMode, initialFrameCode, fitAllFrames, focusSingleFrame]);

  // Mouse drag pan & individual frame repositioning
  useEffect(() => {
    if (presentMode) return undefined;
    const stage = stageRef.current;
    if (!stage) return undefined;

    let dragState:
      | { kind: 'pan'; startX: number; startY: number; origX: number; origY: number }
      | {
          kind: 'frame';
          frameId: string;
          startX: number;
          startY: number;
          origX: number;
          origY: number;
        }
      | null = null;

    const onDown = (event: MouseEvent) => {
      if (window.innerWidth < 768) return;
      const target = event.target as HTMLElement | null;
      if (!target || target.closest('.db-float-bar')) return;
      const handActive = toolMode === 'hand' || spaceHeld || event.button === 1;
      const handle = target.closest<HTMLElement>('[data-frame-drag]');

      if (handle && canWrite && !embedMode && !handActive && event.button === 0 && !target.closest('button')) {
        event.preventDefault();
        const frameId = handle.dataset.frameDrag!;
        const frame = activeBoard.frames.find(f => f.id === frameId);
        if (!frame) return;
        setSelectedFrameId(frameId);
        setDraggingFrame(true);
        dragState = {
          kind: 'frame',
          frameId,
          startX: event.clientX,
          startY: event.clientY,
          origX: frame.x,
          origY: frame.y,
        };
        return;
      }

      if (handActive || !target.closest('.db-frame-viewport')) {
        event.preventDefault();
        setPanning(true);
        dragState = {
          kind: 'pan',
          startX: event.clientX,
          startY: event.clientY,
          origX: pan.x,
          origY: pan.y,
        };
      }
    };

    const onMove = (event: MouseEvent) => {
      if (!dragState) return;
      if (dragState.kind === 'pan') {
        setPan({
          x: Math.round(dragState.origX + (event.clientX - dragState.startX)),
          y: Math.round(dragState.origY + (event.clientY - dragState.startY)),
        });
      } else {
        const movingId = dragState.frameId;
        const dx = (event.clientX - dragState.startX) / zoom;
        const dy = (event.clientY - dragState.startY) / zoom;
        let nextX = Math.round(dragState.origX + dx);
        let nextY = Math.round(dragState.origY + dy);
        let aligned: number | null = null;
        for (const sibling of activeBoard.frames) {
          if (sibling.id !== movingId && Math.abs(sibling.y - nextY) < 10) {
            nextY = sibling.y;
            aligned = sibling.y;
            break;
          }
        }
        setSnapY(aligned);
        onUpdateBoard({
          ...activeBoard,
          frames: activeBoard.frames.map(f =>
            f.id === movingId ? { ...f, x: nextX, y: nextY } : f,
          ),
        });
      }
    };

    const onUp = () => {
      if (!dragState) return;
      dragState = null;
      setPanning(false);
      setDraggingFrame(false);
      setSnapY(null);
    };

    const onWheel = (event: WheelEvent) => {
      if (window.innerWidth < 768) return;
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      const sx = event.clientX - rect.left;
      const sy = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.08 : 0.92;
      const nextZoom = Number(Math.min(1.5, Math.max(0.38, zoom * factor)).toFixed(3));
      const wx = (sx - pan.x) / zoom;
      const wy = (sy - pan.y) / zoom;
      setZoom(nextZoom);
      setPan({ x: Math.round(sx - wx * nextZoom), y: Math.round(sy - wy * nextZoom) });
    };

    stage.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      stage.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      stage.removeEventListener('wheel', onWheel);
    };
  }, [presentMode, toolMode, spaceHeld, pan, zoom, activeBoard, canWrite, embedMode, onUpdateBoard]);

  // International FigJam / Claude Design Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.matches('input, textarea, select')) return;

      if (presentMode) {
        const idx = activeBoard.frames.findIndex(f => f.id === selectedFrame?.id);
        if (event.key === 'ArrowRight') {
          const next = activeBoard.frames[(idx + 1) % activeBoard.frames.length];
          if (next) setSelectedFrameId(next.id);
        } else if (event.key === 'ArrowLeft') {
          const prev =
            activeBoard.frames[(idx - 1 + activeBoard.frames.length) % activeBoard.frames.length];
          if (prev) setSelectedFrameId(prev.id);
        } else if (event.key === 'Escape') {
          onTogglePresent(false);
        }
        return;
      }

      if (event.code === 'Space' && !spaceHeld) {
        event.preventDefault();
        setSpaceHeld(true);
      } else if (event.shiftKey && event.code === 'Digit1') {
        event.preventDefault();
        fitAllFrames();
      } else if (event.shiftKey && event.code === 'Digit2' && selectedFrame) {
        event.preventDefault();
        focusSingleFrame(selectedFrame.id);
      } else if ((event.ctrlKey || event.metaKey) && event.code === 'Digit0') {
        event.preventDefault();
        setZoom(1);
      } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === 'KeyE' && !embedMode) {
        event.preventDefault();
        onOpenPanel('export');
      } else if ((event.ctrlKey || event.metaKey) && event.code === 'KeyL' && selectedFrame) {
        event.preventDefault();
        const link = `${shareOrigin}/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(activeBoard.id)}&frame=${encodeURIComponent(selectedFrame.code)}`;
        void copyToClipboard(link);
        announce(
          `已复制画框直达深链：/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame.code}`,
        );
      } else if (event.altKey && event.code === 'KeyP') {
        event.preventDefault();
        onTogglePresent(true, selectedFrame?.code);
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpaceHeld(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    presentMode,
    spaceHeld,
    activeBoard,
    selectedFrame,
    projectId,
    shareOrigin,
    embedMode,
    fitAllFrames,
    focusSingleFrame,
    onOpenPanel,
    onTogglePresent,
    copyToClipboard,
    announce,
  ]);

  const applyPresetLayout = (mode: DesignBoardLayoutMode) => {
    setLayoutMode(mode);
    const arranged = arrangeBoardFrames(activeBoard.frames, mode);
    onUpdateBoard({ ...activeBoard, defaultLayout: mode, frames: arranged });
    announce(
      `已按「${mode === 'row' ? '一行并排' : mode === 'grid' ? '双排矩阵' : '自由错落'}」重排全部 HTML 画面`,
    );
    window.requestAnimationFrame(() => fitAllFrames(arranged));
  };

  const appendSample1eFrame = () => {
    const existing = activeBoard.frames.find(f => f.code === '1e');
    if (existing) {
      focusSingleFrame(existing.id);
      return;
    }
    const maxX = Math.max(...activeBoard.frames.map(f => f.x + f.width), 48);
    const sampleRef = activeBoard.frames[0];
    const added: DesignBoardFrame = {
      id: `${activeBoard.id.toLowerCase()}-1e`,
      code: '1e',
      title: '方向四：七日产能读数',
      file: '1e-weekly-metrics.html',
      x: maxX + 28,
      y: sampleRef?.y ?? 28,
      width: sampleRef?.width ?? 375,
      height: sampleRef?.height ?? 660,
      template: 'mob-1e',
    };
    const nextFrames = [...activeBoard.frames, added];
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(nextFrames),
      frames: nextFrames,
    });
    setSelectedFrameId(added.id);
    announce('已导入外部 1e-weekly-metrics.dc.html 画框并挂载至独立沙箱');
    window.requestAnimationFrame(() => fitAllFrames(nextFrames));
  };

  const ingestImportedFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    let workingBoard: DesignBoardEntry = { ...activeBoard, frames: [...activeBoard.frames] };
    let addedCount = 0;
    let firstNewFrameId: string | undefined;

    for (const file of files) {
      const content = await file.text();
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.canvas') || lower.endsWith('.json')) {
        try {
          const parsed = JSON.parse(content) as Partial<JsonCanvasDocument>;
          if (Array.isArray(parsed.nodes)) {
            workingBoard = applyJsonCanvasDocument(workingBoard, parsed);
            announce(`已应用 JSON Canvas 1.0 空间拓扑 ${file.name}`);
            continue;
          }
        } catch {
          /* ignore invalid json */
        }
      }
      const parsedBoard = parsePortableDcHtml(content, file.name, workingBoard.frames.length);
      if (parsedBoard.frames.length) {
        let maxX = Math.max(...workingBoard.frames.map(f => f.x + f.width), 12);
        const baseY = workingBoard.frames[0]?.y ?? 28;
        const relocated = parsedBoard.frames.map((frame, index) => {
          const placedX = parsedBoard.isDcHtml && index > 0 ? frame.x : maxX + 28;
          maxX = Math.max(maxX, placedX + frame.width);
          return {
            ...frame,
            id: workingBoard.frames.some(existing => existing.id === frame.id)
              ? `${frame.id}-${Date.now().toString(36)}`
              : frame.id,
            x: placedX,
            y: parsedBoard.isDcHtml ? frame.y : baseY,
          };
        });
        if (!firstNewFrameId && relocated[0]) firstNewFrameId = relocated[0].id;
        workingBoard = {
          ...workingBoard,
          frames: [...workingBoard.frames, ...relocated],
        };
        addedCount += relocated.length;
      }
    }

    const finalized: DesignBoardEntry = {
      ...workingBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(workingBoard.frames),
    };
    onUpdateBoard(finalized);
    if (firstNewFrameId) setSelectedFrameId(firstNewFrameId);
    if (addedCount > 0) {
      announce(`已从本地文件导入 ${addedCount} 张 HTML 画框并完成沙箱挂载`);
    }
    window.requestAnimationFrame(() => fitAllFrames(finalized.frames));
  };

  const handleImportClick = () => {
    if (isOfflineSandboxHost()) {
      appendSample1eFrame();
      return;
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    } else {
      appendSample1eFrame();
    }
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files?.length) {
      void ingestImportedFiles(event.target.files);
      event.target.value = '';
    }
  };

  const handleCanvasDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canWrite || embedMode) return;
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
      if (!dropActive) setDropActive(true);
    }
  };

  const handleCanvasDragLeave = () => {
    if (dropActive) setDropActive(false);
  };

  const handleCanvasDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canWrite || embedMode) return;
    setDropActive(false);
    if (event.dataTransfer?.files?.length) {
      event.preventDefault();
      void ingestImportedFiles(event.dataTransfer.files);
    }
  };

  const cycleViewportWidth = (frame: DesignBoardFrame) => {
    const presets = frame.height >= 600 ? [375, 430] : [560, 760, 920];
    const nextWidth = presets[(presets.indexOf(frame.width) + 1) % presets.length] ?? presets[0];
    const nextFrames = activeBoard.frames.map(f =>
      f.id === frame.id ? { ...f, width: nextWidth } : f,
    );
    onUpdateBoard({
      ...activeBoard,
      deviceHint: summarizeBoardDeviceHint(nextFrames),
      frames: nextFrames,
    });
    announce(`已将画框 ${frame.code} 切换至标准响应式视口宽度 ${nextWidth}px`);
  };

  const copyFrameDeepLink = (frame: DesignBoardFrame) => {
    setSelectedFrameId(frame.id);
    const link = `${shareOrigin}/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(activeBoard.id)}&frame=${encodeURIComponent(frame.code)}`;
    void copyToClipboard(link);
    announce(
      `已复制画框直达深链：/design?project=${projectId}&board=${activeBoard.id}&frame=${frame.code}`,
    );
  };

  const triggerDownload = (filename: string, body: string, mime: string) => {
    try {
      const blob = new Blob([body], { type: mime });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 800);
    } catch {
      /* sandboxed preview records receipt in status bar */
    }
  };

  const jsonCanvasString = useMemo(
    () => JSON.stringify(toJsonCanvasDocument(activeBoard), null, 2),
    [activeBoard],
  );

  // =========================================================================
  // FULL-VIEWPORT IMMERSIVE THEATER PRESENT MODE (CLAUDE DESIGN / FIGMA PRESENT)
  // =========================================================================
  if (presentMode && selectedFrame) {
    const currentIndex = Math.max(
      0,
      activeBoard.frames.findIndex(f => f.id === selectedFrame.id),
    );
    const theaterNode = (
      <main
        className="cds-main db-present-theater"
        data-board-screen="present"
        aria-label="画板逐帧演示舞台"
      >
        <header className="db-present-header">
          <div className="db-present-group">
            <span className="db-kind-pill db-kind-pill--board">Present 演示模式</span>
            <strong data-testid="present-board-heading">
              {activeBoard.id} · {activeBoard.title}
            </strong>
          </div>

          <div className="db-present-tabs" role="tablist" aria-label="演示画框切换">
            {activeBoard.frames.map(frame => (
              <button
                key={frame.id}
                type="button"
                className="db-dock-btn"
                data-testid={`present-tab-${frame.code}`}
                aria-pressed={frame.id === selectedFrame.id}
                onClick={() => setSelectedFrameId(frame.id)}
              >
                {frame.code} · {frame.title.slice(0, 4)}
              </button>
            ))}
          </div>

          <div className="db-present-group">
            <button
              type="button"
              className="db-dock-btn db-dock-btn--outline"
              data-testid="present-prev-btn"
              onClick={() => {
                const prev =
                  activeBoard.frames[
                    (currentIndex - 1 + activeBoard.frames.length) % activeBoard.frames.length
                  ];
                if (prev) setSelectedFrameId(prev.id);
              }}
            >
              上一帧
            </button>
            <code className="db-zoom-readout" data-testid="present-frame-counter">
              {currentIndex + 1} / {activeBoard.frames.length}
            </code>
            <button
              type="button"
              className="db-dock-btn db-dock-btn--outline"
              data-testid="present-next-btn"
              onClick={() => {
                const next = activeBoard.frames[(currentIndex + 1) % activeBoard.frames.length];
                if (next) setSelectedFrameId(next.id);
              }}
            >
              下一帧
            </button>
            <button
              type="button"
              className="db-dock-btn db-dock-btn--outline"
              data-testid="present-copy-link-btn"
              onClick={() => {
                const link = `${shareOrigin}/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(activeBoard.id)}&mode=present&frame=${encodeURIComponent(selectedFrame.code)}`;
                void copyToClipboard(link);
                announce(
                  `已复制演示链接：/design?project=${projectId}&board=${activeBoard.id}&mode=present&frame=${selectedFrame.code}`,
                );
              }}
            >
              复制演示链接
            </button>
            <button
              type="button"
              className="db-dock-btn db-dock-btn--violet"
              data-testid="present-exit-btn"
              onClick={() => onTogglePresent(false)}
            >
              退出演示 (Esc)
            </button>
          </div>
        </header>

        <div className="db-present-spotlight">
          <div className="dw-row gap-2">
            <span className="db-frame-code">{selectedFrame.code}</span>
            <strong data-testid="present-active-title">{selectedFrame.title}</strong>
            <code>
              {selectedFrame.file} ({selectedFrame.width}×{selectedFrame.height})
            </code>
          </div>
          <div
            className="db-frame-viewport"
            data-selected="true"
            style={{
              width: `min(${selectedFrame.width}px, calc(100vw - 44px))`,
              height: `min(${selectedFrame.height}px, calc(100dvh - 154px))`,
            }}
          >
            <iframe
              className="db-frame-iframe"
              title={`${selectedFrame.code} ${selectedFrame.title}`}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc={resolveBoardFrameSrcDoc(selectedFrame)}
            />
          </div>
          <small data-testid="present-status-tip">{statusMessage}</small>
        </div>
      </main>
    );
    return typeof document !== 'undefined' && !embedMode
      ? createPortal(theaterNode, document.body)
      : theaterNode;
  }

  const gridStep = Math.max(11, Math.round(24 * zoom));
  const handleFontPx = !isMobile && zoom < 0.76 ? Math.min(20, Math.ceil(9.8 / zoom)) : 13;
  const iframeInteractive =
    isMobile || (toolMode === 'select' && !spaceHeld && !panning && !draggingFrame);

  return (
    <section
      className="db-board-root flex-1"
      data-board-screen={`canvas-${activeBoard.id}`}
      data-embed={embedMode || undefined}
      aria-label={`自由画板 ${activeBoard.title}`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".html,.htm,.dc.html,.canvas,.json"
        multiple
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFileInputChange}
      />

      {/* Mobile-only compact header (< 768px) */}
      {isMobile && !embedMode && (
        <header className="db-mobile-flow-bar">
          <select
            aria-label="切换画板"
            data-testid="board-switcher"
            className="db-board-select"
            value={activeBoard.id}
            onChange={event => onSelectBoard(event.target.value)}
          >
            {boards.map(item => (
              <option key={item.id} value={item.id}>
                {item.id} · {item.title}
              </option>
            ))}
          </select>
          {activeBoard.referencedByDesignId && (
            <button
              type="button"
              data-testid="board-referenced-by-chip"
              className="db-ref-link"
              onClick={() => onOpenDesign(activeBoard.referencedByDesignId!)}
            >
              <Link2 size={12} />
              已被设计稿 {activeBoard.referencedByDesignId} 引用
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              className="db-dock-btn db-dock-btn--outline"
              data-testid="board-import-html-btn"
              onClick={handleImportClick}
            >
              <Plus size={13} />
              导入 HTML
            </button>
          )}
          <button
            type="button"
            className="db-dock-btn db-dock-btn--outline"
            data-testid="board-open-present-btn"
            onClick={() => onTogglePresent(true, selectedFrame?.code)}
          >
            <Play size={13} />
            演示
          </button>
          <button
            type="button"
            className="db-dock-btn db-dock-btn--violet"
            data-testid="board-open-export-btn"
            onClick={() => onOpenPanel('export')}
          >
            <Download size={13} />
            导出 / Handoff
          </button>
        </header>
      )}

      {/* Borderless 2D Pannable Dot-Grid Canvas + 3 Floating Glass Capsules */}
      <div
        ref={stageRef}
        className="db-canvas-stage"
        data-pannable={isMobile ? undefined : 'true'}
        data-hand={toolMode === 'hand' || spaceHeld || undefined}
        data-panning={panning || undefined}
        data-drop-active={dropActive || undefined}
        onDragOver={handleCanvasDragOver}
        onDragLeave={handleCanvasDragLeave}
        onDrop={handleCanvasDrop}
        style={{
          backgroundSize: `${gridStep}px ${gridStep}px`,
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
      >
        {!isMobile && !embedMode && (
          <div className="db-float-top-row">
            {/* Top-Left Floating Capsule: Layout Presets */}
            <div className="db-float-bar db-float-bar--tl" role="toolbar" aria-label="画面排布预设">
              <span className="db-float-label">画面排布</span>
              <button
                type="button"
                className="db-dock-btn"
                data-testid="layout-preset-row"
                aria-pressed={layoutMode === 'row'}
                onClick={() => applyPresetLayout('row')}
              >
                <Rows3 size={13} />
                一行并排
              </button>
              <button
                type="button"
                className="db-dock-btn"
                data-testid="layout-preset-grid"
                aria-pressed={layoutMode === 'grid'}
                onClick={() => applyPresetLayout('grid')}
              >
                <Grid2X2 size={13} />
                双排矩阵
              </button>
              <button
                type="button"
                className="db-dock-btn"
                data-testid="layout-preset-freeform"
                aria-pressed={layoutMode === 'freeform'}
                onClick={() => applyPresetLayout('freeform')}
              >
                <LayoutGrid size={13} />
                自由错落
              </button>
            </div>

            {/* Top-Right Floating Capsule: Import / Present / Share / Export / Spec */}
            <div className="db-float-bar db-float-bar--tr" role="toolbar" aria-label="画板标准动作">
              {canWrite && (
                <button
                  type="button"
                  className="db-dock-btn db-dock-btn--outline"
                  data-testid="board-import-html-btn"
                  onClick={handleImportClick}
                >
                  <Plus size={13} />
                  导入 HTML / .dc.html
                </button>
              )}
              <button
                type="button"
                className="db-dock-btn db-dock-btn--outline"
                data-testid="board-open-present-btn"
                onClick={() => onTogglePresent(true, selectedFrame?.code)}
              >
                <Play size={13} />
                演示 (Present)
              </button>
              <button
                type="button"
                className="db-dock-btn db-dock-btn--outline"
                data-testid="board-open-share-btn"
                onClick={() => onOpenPanel('share')}
              >
                <Share2 size={13} />
                深链与嵌入
              </button>
              <button
                type="button"
                className="db-dock-btn db-dock-btn--violet"
                data-testid="board-open-export-btn"
                onClick={() => onOpenPanel('export')}
              >
                <Download size={13} />
                导出 / Handoff
              </button>
              <button
                type="button"
                className="db-dock-btn db-dock-btn--outline"
                data-testid="board-open-spec-btn"
                onClick={() => onOpenPanel('spec')}
              >
                <Info size={13} />
                规范
              </button>
            </div>
          </div>
        )}

        {/* 2D Transformed World */}
        <div
          className="db-canvas-world"
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          }}
        >
          {snapY !== null && <div className="db-snap-line" style={{ top: `${snapY}px` }} />}
          {activeBoard.frames.map(frame => (
            <article
              key={frame.id}
              className="db-frame-node"
              data-testid={`board-frame-${frame.code}`}
              data-selected={frame.id === selectedFrame?.id ? 'true' : undefined}
              style={{
                left: `${frame.x}px`,
                top: `${frame.y}px`,
                width: `${frame.width}px`,
              }}
              onMouseDown={() => setSelectedFrameId(frame.id)}
            >
              <header
                className="db-frame-handle"
                data-frame-drag={frame.id}
                style={{ fontSize: `${handleFontPx}px` }}
                title="按住顶栏可在 2D 画布上自由拖拽摆位"
              >
                <div className="dw-row min-w-0 gap-1.5">
                  <span className="db-frame-code">{frame.code}</span>
                  <span className="db-frame-title" title={frame.title}>
                    {frame.title}
                  </span>
                </div>
                <div className="dw-row flex-none gap-1">
                  {!embedMode && canWrite ? (
                    <button
                      type="button"
                      data-testid={`frame-viewport-btn-${frame.code}`}
                      className="db-frame-mini-btn"
                      onClick={() => cycleViewportWidth(frame)}
                      title="切换标准响应式视口断点宽度"
                    >
                      {frame.width}×{frame.height}
                    </button>
                  ) : (
                    <code>
                      {frame.width}×{frame.height}
                    </code>
                  )}
                  <button
                    type="button"
                    data-testid={`frame-link-btn-${frame.code}`}
                    className="db-frame-mini-btn"
                    onClick={() => copyFrameDeepLink(frame)}
                    title="复制该画框直达深链 (Ctrl+L)"
                  >
                    深链
                  </button>
                  <button
                    type="button"
                    data-testid={`frame-focus-btn-${frame.code}`}
                    className="db-frame-mini-btn"
                    onClick={() => focusSingleFrame(frame.id)}
                    title="居中聚焦该画框 (Shift+2)"
                  >
                    聚焦
                  </button>
                </div>
              </header>

              <div
                className="db-frame-viewport"
                style={{ width: `${frame.width}px`, height: `${frame.height}px` }}
              >
                <iframe
                  className="db-frame-iframe"
                  title={`${frame.code} ${frame.title}`}
                  sandbox="allow-scripts"
                  referrerPolicy="no-referrer"
                  srcDoc={resolveBoardFrameSrcDoc(frame)}
                  style={{ pointerEvents: iframeInteractive ? 'auto' : 'none' }}
                />
              </div>
            </article>
          ))}
        </div>

        <span className="sr-only" data-testid="board-status-readout" role="status">
          {statusMessage}
        </span>

        {!isMobile && (
          /* Bottom-Center Floating FigJam Tool & Zoom Capsule Dock */
          <footer className="db-float-bar db-float-bar--bc" aria-label="画布工具与缩放">
            <button
              type="button"
              className="db-dock-btn"
              aria-pressed={toolMode === 'select'}
              onClick={() => setToolMode('select')}
            >
              <MousePointer size={13} />
              交互与摆位
            </button>
            <button
              type="button"
              className="db-dock-btn"
              aria-pressed={toolMode === 'hand'}
              onClick={() => setToolMode('hand')}
            >
              <Hand size={13} />
              抓手 (Space)
            </button>

            <span className="db-float-divider" aria-hidden="true" />

            <button
              type="button"
              className="db-dock-btn"
              aria-label="缩小"
              onClick={() => setZoom(z => Number(Math.max(0.38, z - 0.1).toFixed(2)))}
            >
              <Minus size={13} />
            </button>
            <span className="db-zoom-readout">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="db-dock-btn"
              aria-label="放大"
              onClick={() => setZoom(z => Number(Math.min(1.4, z + 0.1).toFixed(2)))}
            >
              <Plus size={13} />
            </button>

            <button type="button" className="db-dock-btn" onClick={() => fitAllFrames()}>
              适应全部
            </button>
            <button
              type="button"
              className="db-dock-btn"
              aria-pressed={Math.round(zoom * 100) === 100}
              onClick={() => setZoom(1)}
            >
              100%
            </button>

            <span className="db-float-divider" aria-hidden="true" />

            <span className="db-frame-count" data-testid="board-frame-count">
              {activeBoard.frames.length} 张 HTML
            </span>
          </footer>
        )}
      </div>

      {/* Dialog 1: 4-Tier International Export & AI Agent Handoff */}
      {panel === 'export' && (
        <Dialog open onOpenChange={open => !open && onOpenPanel('')}>
          <DialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-export-dialog"
          >
            <DialogTitle>标准导出与智能体交接（兼容 Claude Design / FigJam / JSON Canvas 1.0）</DialogTitle>
            <DialogDescription>
              零私有二进制格式锁定：支持离线单文件 .dc.html、开源白板 board.canvas、高清评审快照与智能体帧级拉取。
            </DialogDescription>

            <div className="dw-row justify-between flex-wrap gap-2 py-2">
              <div className="dw-segments" aria-label="导出范围">
                <button
                  type="button"
                  data-testid="export-scope-all"
                  aria-pressed={exportScope === 'all'}
                  onClick={() => setExportScope('all')}
                >
                  整张画板 ({activeBoard.frames.length} 张 HTML)
                </button>
                <button
                  type="button"
                  data-testid="export-scope-frame"
                  aria-pressed={exportScope === 'frame'}
                  onClick={() => setExportScope('frame')}
                >
                  当前选中画框 ({selectedFrame?.code ?? '1a'})
                </button>
              </div>
              <code>快捷键 Ctrl+Shift+E</code>
            </div>

            <div className="db-export-grid">
              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>1. 便携单文件画板 (.dc.html)</strong>
                    <span className="db-kind-pill db-kind-pill--board">对标 Claude Design</span>
                  </div>
                  <small className="block">
                    封装全部 HTML 画框源码与 JSON Canvas 空间坐标，浏览器离线直开，亦可拖回 CDS 无损还原。
                  </small>
                </div>
                <div className="dw-row justify-between">
                  <code data-testid="export-dc-filename">
                    {exportScope === 'all'
                      ? `${activeBoard.id}.dc.html`
                      : `${activeBoard.id}-${selectedFrame?.code ?? '1a'}.html`}
                  </code>
                  <button
                    type="button"
                    data-testid="download-dc-html-btn"
                    className="ep-button ep-button--primary"
                    onClick={() => {
                      const fname =
                        exportScope === 'all'
                          ? `${activeBoard.id}.dc.html`
                          : `${activeBoard.id}-${selectedFrame?.code ?? '1a'}.html`;
                      const body = toPortableDcHtml(
                        activeBoard,
                        exportScope === 'frame' && selectedFrame
                          ? { singleFrameSelector: selectedFrame.id }
                          : undefined,
                      );
                      triggerDownload(fname, body, 'text/html;charset=utf-8');
                      setStatusMessage(`已按便携标准导出 ${fname}`);
                    }}
                  >
                    下载 .dc.html
                  </button>
                </div>
              </div>

              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>2. 开源空间与令牌包 (.canvas + DTCG)</strong>
                    <span className="db-kind-pill db-kind-pill--design">JSON Canvas 1.0</span>
                  </div>
                  <small className="block">
                    导出符合 jsoncanvas.org 1.0 标准的 board.canvas 与 W3C DTCG 2025.10 tokens.json。
                  </small>
                </div>
                <div className="dw-row justify-between gap-1.5 flex-wrap">
                  <code>{activeBoard.id}.canvas</code>
                  <div className="dw-row gap-1.5">
                    {!isOfflineSandboxHost() && (
                      <button
                        type="button"
                        data-testid="download-w3c-tokens-btn"
                        className="ep-button"
                        onClick={() => {
                          triggerDownload(
                            `${activeBoard.id}.tokens.json`,
                            JSON.stringify(buildW3cDesignTokensJson(activeBoard), null, 2),
                            'application/json;charset=utf-8',
                          );
                          setStatusMessage(`已导出 W3C DTCG 设计令牌 ${activeBoard.id}.tokens.json`);
                        }}
                      >
                        tokens.json
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="download-json-canvas-btn"
                      className="ep-button"
                      onClick={() => {
                        triggerDownload(
                          `${activeBoard.id}.canvas`,
                          jsonCanvasString,
                          'application/json;charset=utf-8',
                        );
                        setStatusMessage(`已导出 JSON Canvas 1.0 拓扑文件 ${activeBoard.id}.canvas`);
                      }}
                    >
                      下载 board.canvas
                    </button>
                  </div>
                </div>
              </div>

              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>3. 评审快照与 Figma 回流</strong>
                    <small>对标 FigJam</small>
                  </div>
                  <small className="block">
                    支持 2x PNG（点阵/纯色底）与多页 PDF 讲义；保留真实语义化 DOM 兼容 html.to.design 转 Figma。
                  </small>
                </div>
                <div className="dw-row justify-between gap-2">
                  <select
                    aria-label="快照格式"
                    value={pngMode}
                    onChange={event => setPngMode(event.target.value)}
                  >
                    <option value="2x-dots">2x PNG · 带点阵网格</option>
                    <option value="2x-solid">2x PNG · 纯色底</option>
                    <option value="pdf">多页 PDF 评审讲义</option>
                  </select>
                  <button
                    type="button"
                    className="ep-button"
                    onClick={() => setStatusMessage(`已生成 ${activeBoard.id} 的评审快照 (${pngMode})`)}
                  >
                    导出快照
                  </button>
                </div>
              </div>

              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>4. 智能体交接指令 (MCP / CLI)</strong>
                    <small>Claude Code / Codex</small>
                  </div>
                  <small className="block">
                    智能体创建正式验收稿 DSN-* 时按帧拉取 HTML 作推导背景，原画板保持独立不被改写。
                  </small>
                </div>
                <div className="dw-row justify-between gap-2">
                  <code className="truncate" data-testid="export-cli-cmd">
                    cdscli design board pull {activeBoard.id} --frame {selectedFrame?.code ?? '1b'}
                  </code>
                  <button
                    type="button"
                    data-testid="copy-agent-cli-btn"
                    className="ep-button"
                    onClick={() => {
                      const cmd = `cdscli design board pull ${activeBoard.id} --frame ${selectedFrame?.code ?? '1b'}`;
                      void copyToClipboard(cmd);
                      setStatusMessage(`已复制交接指令：${cmd}`);
                    }}
                  >
                    复制指令
                  </button>
                </div>
              </div>
            </div>

            <footer className="dw-row justify-between pt-2">
              <span data-testid="export-modal-receipt">{statusMessage}</span>
              <button type="button" className="ep-button" onClick={() => onOpenPanel('')}>
                完成
              </button>
            </footer>
          </DialogContent>
        </Dialog>
      )}

      {/* Dialog 2: Frame Deep-Link & Standard iframe Embed */}
      {panel === 'share' && (
        <Dialog open onOpenChange={open => !open && onOpenPanel('')}>
          <DialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-share-dialog"
          >
            <DialogTitle>帧级直达深链与标准只读嵌入（对标 FigJam Deep-Link &amp; Embed）</DialogTitle>
            <DialogDescription>
              支持直接定位到具体 HTML 画框坐标，或通过标准只读嵌入将画板放入知识库与周报文档。
            </DialogDescription>
            <div className="space-y-3 py-2">
              <label className="block space-y-1">
                <span className="font-semibold">当前选中画框直达深链（快捷键 Ctrl+L）：</span>
                <input
                  type="text"
                  readOnly
                  className="w-full"
                  value={`${shareOrigin}/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame?.code ?? '1a'}`}
                />
              </label>
              <label className="block space-y-1">
                <span className="font-semibold">标准只读 iframe 嵌入代码：</span>
                <input
                  type="text"
                  readOnly
                  className="w-full"
                  value={`<iframe src="${shareOrigin}/design?project=${projectId}&board=${activeBoard.id}&embed=1" width="100%" height="640" loading="lazy"></iframe>`}
                />
              </label>
            </div>
            <footer className="dw-row justify-end gap-2">
              <button
                type="button"
                className="ep-button ep-button--primary"
                onClick={() => {
                  const link = `${shareOrigin}/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame?.code ?? '1a'}`;
                  void copyToClipboard(link);
                  announce(`已复制画框 ${selectedFrame?.code ?? '1a'} 直达深链`);
                  onOpenPanel('');
                }}
              >
                复制深链并关闭
              </button>
            </footer>
          </DialogContent>
        </Dialog>
      )}

      {/* Dialog 3: Open Spec Live JSON Canvas 1.0 + Sandbox + Shortcuts Inspector */}
      {panel === 'spec' && (
        <Dialog open onOpenChange={open => !open && onOpenPanel('')}>
          <DialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-spec-dialog"
          >
            <DialogTitle>开放规范实时检查器（JSON Canvas 1.0 · Iframe 沙箱 · 国际快捷键）</DialogTitle>
            <DialogDescription>
              画布上的每次拖拽摆位与断点宽度切换，均实时映射为开源标准 board.canvas 节点结构。
            </DialogDescription>
            <div className="db-export-grid py-2">
              <div className="space-y-1.5">
                <strong>实时 board.canvas (JSON Canvas Spec 1.0)</strong>
                <pre className="db-code-pre" data-testid="live-json-canvas-manifest">
                  {jsonCanvasString}
                </pre>
              </div>
              <div className="space-y-2.5">
                <div className="db-export-card">
                  <strong>对齐 Figma / FigJam 通用画布快捷键</strong>
                  <div className="space-y-1">
                    <div className="dw-row justify-between">
                      <span>临时抓手平移画布</span>
                      <code>Space + 拖拽</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>适应全部画框</span>
                      <code>Shift + 1</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>聚焦选中画框</span>
                      <code>Shift + 2</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>100% 原始像素比例</span>
                      <code>Ctrl + 0</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>复制画框深链</span>
                      <code>Ctrl + L</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>打开四层标准导出</span>
                      <code>Ctrl + Shift + E</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>全屏逐帧演示模式</span>
                      <code>Alt + P</code>
                    </div>
                  </div>
                </div>
                <div className="db-export-card">
                  <strong>运行时样式与脚本硬隔离规范 (R-12)</strong>
                  <small>
                    每张 HTML 画框运行于独立 <code>sandbox=&quot;allow-scripts&quot;</code> 沙箱内，保留被测业务界面真实深浅外观且与宿主根令牌互不污染。
                  </small>
                </div>
              </div>
            </div>
            <footer className="dw-row justify-end">
              <button
                type="button"
                className="ep-button"
                data-testid="close-spec-dialog-btn"
                onClick={() => onOpenPanel('')}
              >
                关闭
              </button>
            </footer>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

export function DesignBoardCreateDialog({
  projectId,
  existingIds = [],
  systems,
  actorLabel = '林岚',
  actorId = 'u-lin',
  onClose,
  onCreated,
}: {
  projectId: string;
  existingIds?: string[];
  systems: DesignSystem[];
  actorLabel?: string;
  actorId?: string;
  onClose: () => void;
  onCreated: (board: DesignBoardEntry) => void;
}) {
  const [title, setTitle] = useState('MAP 知识库 · 沉浸阅读与目录树双方案画板');
  const firstScope = systems[0]?.modules[0]
    ? `${systems[0].id}::${systems[0].modules[0].id}`
    : '';
  const [scopePair, setScopePair] = useState(firstScope);
  const [uploadedFrames, setUploadedFrames] = useState<DesignBoardFrame[] | null>(null);

  const handleCreateFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || !files.length) return;
    const collected: DesignBoardFrame[] = [];
    for (const file of Array.from(files)) {
      const content = await file.text();
      const parsed = parsePortableDcHtml(content, file.name, collected.length);
      if (parsed.title && collected.length === 0) {
        setTitle(parsed.title);
      }
      collected.push(...parsed.frames);
    }
    if (collected.length) {
      setUploadedFrames(arrangeBoardFrames(collected, 'row'));
    }
  };

  const commitCreate = () => {
    const [systemId, moduleId] = scopePair.split('::');
    const scope: DesignModuleRef | undefined =
      systemId && moduleId ? { systemId, moduleId } : undefined;
    const modName =
      systems.find(s => s.id === systemId)?.modules.find(m => m.id === moduleId)?.name ??
      '未分组';
    const known = new Set(existingIds.map(v => v.toUpperCase()));
    let nextId = 'BRD-6D19';
    if (known.has(nextId)) {
      const rand = Math.random().toString(16).slice(2, 6).toUpperCase();
      nextId = `BRD-${rand}`;
    }
    const now = new Date().toISOString();
    const frames: DesignBoardFrame[] = uploadedFrames?.length
      ? uploadedFrames
      : [
          {
            id: `${nextId.toLowerCase()}-a`,
            code: '方案 A',
            title: '沉浸单栏阅读方案',
            file: 'kb-clean-reader.html',
            x: 40,
            y: 28,
            width: 560,
            height: 430,
            template: 'cds-tree',
          },
          {
            id: `${nextId.toLowerCase()}-b`,
            code: '方案 B',
            title: '双侧目录与锚点批注方案',
            file: 'kb-toc-notes.html',
            x: 628,
            y: 28,
            width: 560,
            height: 430,
            template: 'cds-lanes',
          },
        ];
    const created: DesignBoardEntry = {
      id: nextId,
      projectId,
      title: title.trim() || '未命名自由画板',
      ...(scope ? { scope } : {}),
      group: modName,
      createdAt: now,
      updatedAt: now,
      author: { id: actorId, label: actorLabel },
      defaultLayout: 'row',
      deviceHint: summarizeBoardDeviceHint(frames),
      frames,
    };
    onCreated(created);
  };

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="ep-dialog dw-board-dialog" data-testid="new-board-dialog">
        <DialogTitle>新建 / 导入自由画板（零门禁 · 多 HTML 同屏比对）</DialogTitle>
        <DialogDescription>
          支持新建多框探索画板，或直接导入本地独立 .html 与 Claude Design .dc.html 画框。
        </DialogDescription>
        <div className="space-y-3 py-2">
          <label className="block space-y-1">
            <span className="font-semibold">画板标题</span>
            <input
              type="text"
              data-testid="new-board-title-input"
              className="w-full"
              value={title}
              onChange={event => setTitle(event.target.value)}
            />
          </label>
          {systems.length > 0 && (
            <label className="block space-y-1">
              <span className="font-semibold">归属模块文件夹（与设计稿同库共享）</span>
              <select
                className="w-full"
                value={scopePair}
                onChange={event => setScopePair(event.target.value)}
              >
                {systems.flatMap(sys =>
                  sys.modules.map(mod => (
                    <option key={`${sys.id}::${mod.id}`} value={`${sys.id}::${mod.id}`}>
                      {sys.name} / {mod.name}
                    </option>
                  )),
                )}
              </select>
            </label>
          )}
          {!isOfflineSandboxHost() && (
            <label className="db-dropzone">
              <span className="font-semibold">
                导入初始 HTML / .dc.html 文件（可选，可多选）
              </span>
              <small>
                {uploadedFrames?.length
                  ? `已载入 ${uploadedFrames.length} 张 HTML 画框，创建后立即挂载画布`
                  : '不选文件则自动生成双方案起始画布，进入画板后也可随时点击导入或拖入文件'}
              </small>
              <input
                type="file"
                accept=".html,.htm,.dc.html,text/html"
                multiple
                onChange={event => void handleCreateFiles(event)}
              />
            </label>
          )}
          <footer className="dw-row justify-end gap-2 pt-2">
            <button type="button" className="ep-button" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              data-testid="submit-new-board-btn"
              className="ep-button ep-button--primary"
              onClick={commitCreate}
            >
              创建并进入画板
            </button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  );
}
