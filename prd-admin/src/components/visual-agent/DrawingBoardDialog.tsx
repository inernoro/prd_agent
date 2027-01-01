import { AiPending } from '@/components/streaming/AiPending';
import { AiAnswer } from '@/components/streaming/AiAnswer';
import { AiComposer } from '@/components/design/AiComposer';
import { useState, useRef, useCallback, useEffect } from 'react';
import {
  PenTool,
  Eraser,
  RotateCcw,
  ImagePlus,
  Check,
  Minus,
  Plus,
  Square,
  RectangleHorizontal,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { useAuthStore } from '@/stores/authStore';
import { api } from '@/services/api';
import { toast } from '@/lib/toast';
import { ASPECT_OPTIONS, type AspectOptionId } from '@/lib/imageAspectOptions';
import { AiTranscript } from '@/components/streaming/AiTranscript';
import { readSseStream } from '@/lib/sse';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useReaderSidebar } from '@/components/context-ask/ReaderSidebar';
import { SidebarResizeHandle } from '@/components/ui/SidebarResizeHandle';

// ─── Types ────────────────────────────────────────────

type ChatMsg = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  ts: number;
};

type DrawTool = 'pen' | 'eraser';

// ─── Constants ────────────────────────────────────────

const PRESET_COLORS = [
  '#1a1a1a', '#ffffff', '#ef4444', '#f97316', '#eab308',
  '#22c55e', '#3b82f6', '#8b5cf6', '#ec4899',
];

const BRUSH_SIZES = [2, 4, 8, 14, 24];
const DEFAULT_BRUSH_IDX = 1;

/** 画布背景色（柔和浅灰，替代纯白） */
const CANVAS_BG = '#f0f0f0';

/** 可选的画布比例子集（仅限 ASPECT_OPTIONS 中存在的 id） */
const DRAWING_ASPECT_IDS: AspectOptionId[] = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2'];

/** 根据比例直接使用生成目标尺寸作为画布内部分辨率 */
function computeCanvasDims(aspectId: AspectOptionId): { w: number; h: number } {
  const opt = ASPECT_OPTIONS.find(x => x.id === aspectId);
  const size = opt?.size1k ?? '1024x1024';
  const [wStr, hStr] = size.split('x');
  return { w: parseInt(wStr, 10) || 1024, h: parseInt(hStr, 10) || 1024 };
}

// ─── Props ────────────────────────────────────────────

export type DrawingBoardChatMsg = { role: 'user' | 'assistant'; content: string };

export interface DrawingBoardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 提交宿主工作区的就绪资格；不限制绘画与草稿准备。 */
  canSubmit?: boolean;
  /** 确认后回调：传出画布 data URI + 对话记录 + 建议尺寸 供图片生成使用 */
  onConfirm: (dataUri: string, chatHistory: DrawingBoardChatMsg[], sizeHint: string) => void;
}

// ─── Helper: Parse ASCII art from markdown ───────────

function extractAsciiBlocks(text: string): string[] {
  const blocks: string[] = [];
  const re = /```(?:ascii|text|art|plain)?\s*\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const body = m[1].trimEnd();
    if (body.length > 4) blocks.push(body);
  }
  return blocks;
}

// ─── Component ────────────────────────────────────────

export function DrawingBoardDialog({
  open,
  onOpenChange,
  onConfirm,
  canSubmit = true,
}: DrawingBoardDialogProps) {
  // ── Canvas state ──
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [tool, setTool] = useState<DrawTool>('pen');
  const [color, setColor] = useState('#1a1a1a');
  const [brushIdx, setBrushIdx] = useState(DEFAULT_BRUSH_IDX);
  const [isDrawing, setIsDrawing] = useState(false);
  const lastPosRef = useRef<{ x: number; y: number } | null>(null);

  // ── Aspect ratio ──
  const [aspectId, setAspectId] = useState<AspectOptionId>('4:3');
  const canvasDims = computeCanvasDims(aspectId);

  // ── Chat state ──
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [inputText, setInputText] = useState('');
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const { width } = useBreakpoint();
  const sidebar = useReaderSidebar(Math.min(width - 72, 1100), 470, 340);
  const [showChat, setShowChat] = useState(false);
  const compact = width < 900;

  const brushSize = BRUSH_SIZES[brushIdx];

  // ── Init canvas ──
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      const cvs = canvasRef.current;
      if (!cvs) return;
      cvs.width = canvasDims.w;
      cvs.height = canvasDims.h;
      const ctx = cvs.getContext('2d');
      if (ctx) {
        ctx.fillStyle = CANVAS_BG;
        ctx.fillRect(0, 0, canvasDims.w, canvasDims.h);
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [open, canvasDims.w, canvasDims.h]);

  // ── Drawing helpers ──
  const getPos = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    const cvs = canvasRef.current;
    if (!cvs) return null;
    const rect = cvs.getBoundingClientRect();
    const scaleX = canvasDims.w / rect.width;
    const scaleY = canvasDims.h / rect.height;
    const clientX = 'touches' in e ? e.touches[0]?.clientX ?? 0 : e.clientX;
    const clientY = 'touches' in e ? e.touches[0]?.clientY ?? 0 : e.clientY;
    return {
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * scaleY,
    };
  }, [canvasDims.w, canvasDims.h]);

  const drawAt = useCallback((x: number, y: number) => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext('2d');
    if (!ctx) return;
    ctx.beginPath();
    ctx.arc(x, y, brushSize / 2, 0, Math.PI * 2);
    if (tool === 'pen') {
      ctx.fillStyle = color;
      ctx.globalCompositeOperation = 'source-over';
    } else {
      ctx.fillStyle = CANVAS_BG;
      ctx.globalCompositeOperation = 'source-over';
    }
    ctx.fill();
  }, [tool, brushSize, color]);

  const drawLine = useCallback((from: { x: number; y: number }, to: { x: number; y: number }) => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const steps = Math.max(1, Math.ceil(dist / (brushSize / 3)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      drawAt(from.x + dx * t, from.y + dy * t);
    }
  }, [drawAt, brushSize]);

  const handlePointerDown = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    const pos = getPos(e);
    if (!pos) return;
    setIsDrawing(true);
    lastPosRef.current = pos;
    drawAt(pos.x, pos.y);
  }, [getPos, drawAt]);

  const handlePointerMove = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    if (!isDrawing) return;
    e.preventDefault();
    const pos = getPos(e);
    if (!pos) return;
    if (lastPosRef.current) drawLine(lastPosRef.current, pos);
    lastPosRef.current = pos;
  }, [isDrawing, getPos, drawLine]);

  const handlePointerUp = useCallback(() => {
    setIsDrawing(false);
    lastPosRef.current = null;
  }, []);

  const handleClear = useCallback(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext('2d');
    if (ctx) {
      ctx.fillStyle = CANVAS_BG;
      ctx.fillRect(0, 0, canvasDims.w, canvasDims.h);
    }
  }, [canvasDims.w, canvasDims.h]);

  // ── Upload reference image ──
  const handleUploadRef = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const cvs = canvasRef.current;
          if (!cvs) return;
          const ctx = cvs.getContext('2d');
          if (!ctx) return;
          // Scale to fit canvas, centered
          const cw = canvasDims.w;
          const ch = canvasDims.h;
          const scale = Math.min(cw / img.width, ch / img.height, 1);
          const w = img.width * scale;
          const h = img.height * scale;
          const x = (cw - w) / 2;
          const y = (ch - h) / 2;
          ctx.fillStyle = CANVAS_BG;
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, x, y, w, h);
        };
        img.src = reader.result as string;
      };
      reader.readAsDataURL(file);
    };
    input.click();
  }, [canvasDims.w, canvasDims.h]);

  // ── Render ASCII art on canvas ──
  const renderAsciiOnCanvas = useCallback((ascii: string) => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext('2d');
    if (!ctx) return;

    const cw = canvasDims.w;
    const ch = canvasDims.h;

    ctx.fillStyle = CANVAS_BG;
    ctx.fillRect(0, 0, cw, ch);

    const lines = ascii.split('\n');
    const maxLineLen = Math.max(...lines.map(l => l.length), 1);
    const fontSizeByW = Math.floor((cw - 20) / (maxLineLen * 0.6));
    const fontSizeByH = Math.floor((ch - 20) / lines.length);
    const fontSize = Math.max(6, Math.min(fontSizeByW, fontSizeByH, 16));

    ctx.font = `${fontSize}px "Courier New", "SF Mono", monospace`;
    ctx.fillStyle = '#1a1a1a';
    ctx.textBaseline = 'top';

    const lineHeight = fontSize * 1.2;
    const startY = Math.max(4, (ch - lines.length * lineHeight) / 2);
    const startX = Math.max(4, (cw - maxLineLen * fontSize * 0.6) / 2);

    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], startX, startY + i * lineHeight);
    }

    toast.success('字符画已渲染到画布');
  }, [canvasDims.w, canvasDims.h]);

  // ── Chat: send message via SSE ──
  const sendMessage = useCallback(async () => {
    const text = inputText.trim();
    if (!text || streaming || abortRef.current) return;
    setInputText('');

    const userMsg: ChatMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: text,
      ts: Date.now(),
    };
    const assistantMsg: ChatMsg = {
      id: `a-${Date.now()}`,
      role: 'assistant',
      content: '',
      ts: Date.now(),
    };

    setMessages(prev => [...prev, userMsg, assistantMsg]);
    setStreaming(true);

    const abort = new AbortController();
    abortRef.current = abort;

    try {
      const token = useAuthStore.getState().token;
      const chatMessages = [...messages, userMsg].map(m => ({
        role: m.role,
        content: m.content,
      }));

      const baseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim().replace(/\/+$/, '') ?? '';
      const url = baseUrl
        ? `${baseUrl}/${api.visualAgent.imageMaster.drawingBoard.chat().replace(/^\//, '')}`
        : api.visualAgent.imageMaster.drawingBoard.chat();

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          'X-Client': 'admin',
          'X-App-Name': 'visual-agent',
        },
        body: JSON.stringify({ messages: chatMessages }),
        signal: abort.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(errText || `HTTP ${res.status}`);
      }

      if (!res.body) throw new Error('未收到回答');
      let received = false;
      // 网络分片不等于事件边界。一段字符画可能跨多个数据包。
      await readSseStream(res, ({ data }) => {
        if (!data || data === '[DONE]' || abort.signal.aborted || abortRef.current !== abort) return;
        const event = JSON.parse(data) as { type: string; content?: string };
        if (event.type === 'error') throw new Error(event.content || '未完成回答');
        const delta = event.content;
        if (event.type !== 'text' || !delta) return;
        received = true;
        setMessages(prev => prev.map(m => m.id === assistantMsg.id ? { ...m, content: m.content + delta } : m));
      }, abort.signal);
      if (!received && !abort.signal.aborted) throw new Error('未收到回答');
    } catch (err) {
      if (abort.signal.aborted || abortRef.current !== abort) return;
      toast.error('对话失败', (err as Error).message);
      setMessages(prev => prev.filter(m => m.id !== assistantMsg.id || m.content));
      setInputText(existing => existing || text);
    } finally {
      if (abortRef.current === abort) {
        setStreaming(false);
        abortRef.current = null;
      }
    }
  }, [inputText, streaming, messages]);

  const stopAnswer = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setMessages(prev => prev.filter(m => m.role !== 'assistant' || m.content));
  };

  // ── Confirm: export canvas ──
  const handleConfirm = useCallback(() => {
    if (!canSubmit) return;
    const cvs = canvasRef.current;
    if (!cvs) return;
    const dataUri = cvs.toDataURL('image/png');
    const chatHistory: DrawingBoardChatMsg[] = messages
      .filter(m => m.content.trim())
      .map(m => ({ role: m.role, content: m.content }));
    onConfirm(dataUri, chatHistory, `${canvasDims.w}x${canvasDims.h}`);
  }, [onConfirm, messages, canvasDims.w, canvasDims.h, canSubmit]);

  // ── Cleanup on close ──
  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setShowChat(false);
      setMessages([]);
      setInputText('');
      setStreaming(false);
    }
  }, [open]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // ── Render ──
  const content = (
    <div className="relative flex gap-4 h-full min-h-0 max-[899px]:flex-col">
      {compact && <button type="button" className="h-11 shrink-0 self-end text-sm text-token-primary"
        onClick={() => setShowChat(v => !v)}>{showChat ? '返回画布' : '手绘助手'}</button>}
      {/* ══ Left: Drawing Canvas ══ */}
      <div className={`flex-1 min-w-0 min-h-0 flex-col gap-2 ${compact && showChat ? 'hidden' : 'flex'}`}>
        {/* Toolbar */}
        <div
          className="flex items-center gap-2 px-3 py-2 rounded-xl"
          style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.10)' }}
        >
          {/* Pen */}
          <button
            type="button"
            className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium transition-all"
            style={{
              background: tool === 'pen' ? 'rgba(59,130,246,0.25)' : 'transparent',
              color: tool === 'pen' ? '#93c5fd' : 'rgba(255,255,255,0.55)',
              border: tool === 'pen' ? '1px solid rgba(59,130,246,0.35)' : '1px solid transparent',
            }}
            onClick={() => setTool('pen')}
          >
            <PenTool size={13} />
            画笔
          </button>

          {/* Eraser */}
          <button
            type="button"
            className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium transition-all"
            style={{
              background: tool === 'eraser' ? 'rgba(255,255,255,0.15)' : 'transparent',
              color: tool === 'eraser' ? '#e5e7eb' : 'rgba(255,255,255,0.55)',
              border: tool === 'eraser' ? '1px solid rgba(255,255,255,0.2)' : '1px solid transparent',
            }}
            onClick={() => setTool('eraser')}
          >
            <Eraser size={13} />
            橡皮
          </button>

          <div className="w-px h-4" style={{ background: 'rgba(255,255,255,0.12)' }} />

          {/* Brush size */}
          <button
            type="button"
            className="w-5 h-5 flex items-center justify-center rounded hover-bg-soft"
            style={{ color: 'rgba(255,255,255,0.5)' }}
            onClick={() => setBrushIdx(i => Math.max(0, i - 1))}
          >
            <Minus size={11} />
          </button>
          <div
            className="rounded-full border"
            style={{
              width: Math.max(8, brushSize * 0.7),
              height: Math.max(8, brushSize * 0.7),
              borderColor: 'rgba(255,255,255,0.3)',
              background: tool === 'pen' ? color : 'rgba(255,255,255,0.2)',
            }}
          />
          <button
            type="button"
            className="w-5 h-5 flex items-center justify-center rounded hover-bg-soft"
            style={{ color: 'rgba(255,255,255,0.5)' }}
            onClick={() => setBrushIdx(i => Math.min(BRUSH_SIZES.length - 1, i + 1))}
          >
            <Plus size={11} />
          </button>
          <span className="text-[10px] tabular-nums" style={{ color: 'rgba(255,255,255,0.35)' }}>
            {brushSize}px
          </span>

          <div className="w-px h-4" style={{ background: 'rgba(255,255,255,0.12)' }} />

          {/* Colors */}
          <div className="flex items-center gap-0.5">
            {PRESET_COLORS.map(c => (
              <button
                key={c}
                type="button"
                className="w-4 h-4 rounded-full transition-transform"
                style={{
                  background: c,
                  border: c === color && tool === 'pen'
                    ? '2px solid rgba(59,130,246,0.9)'
                    : c === '#ffffff'
                      ? '1px solid rgba(255,255,255,0.3)'
                      : '1px solid rgba(0,0,0,0.2)',
                  transform: c === color && tool === 'pen' ? 'scale(1.25)' : undefined,
                }}
                onClick={() => { setColor(c); setTool('pen'); }}
              />
            ))}
          </div>

          <div className="flex-1" />

          {/* Upload reference */}
          <button
            type="button"
            className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-all hover-bg-soft"
            style={{ color: 'rgba(255,255,255,0.55)' }}
            title="上传参考图"
            onClick={handleUploadRef}
          >
            <ImagePlus size={13} />
          </button>

          {/* Clear */}
          <button
            type="button"
            className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-all hover-bg-soft"
            style={{ color: 'rgba(255,255,255,0.55)' }}
            onClick={handleClear}
          >
            <RotateCcw size={12} />
            清空
          </button>
        </div>

        {/* Aspect ratio selector */}
        <div
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl"
          style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.06)' }}
        >
          <RectangleHorizontal size={12} style={{ color: 'rgba(255,255,255,0.4)' }} />
          <span className="text-[10px]" style={{ color: 'rgba(255,255,255,0.4)' }}>画布比例</span>
          <div className="w-px h-3 mx-0.5" style={{ background: 'rgba(255,255,255,0.1)' }} />
          {DRAWING_ASPECT_IDS.map(id => (
            <button
              key={id}
              type="button"
              className="px-2 py-0.5 rounded-md text-[10px] font-medium transition-all"
              style={{
                background: aspectId === id ? 'rgba(59,130,246,0.2)' : 'transparent',
                color: aspectId === id ? '#93c5fd' : 'rgba(255,255,255,0.45)',
                border: aspectId === id ? '1px solid rgba(59,130,246,0.3)' : '1px solid transparent',
              }}
              onClick={() => setAspectId(id)}
            >
              {id}
            </button>
          ))}
          <div className="flex-1" />
          <span className="text-[10px] tabular-nums" style={{ color: 'rgba(255,255,255,0.3)' }}>
            {canvasDims.w}×{canvasDims.h}
          </span>
        </div>

        {/* Canvas */}
        <div
          className="flex-1 min-h-0 rounded-xl overflow-hidden flex items-center justify-center"
          style={{ background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.08)' }}
        >
          <canvas
            ref={canvasRef}
            className="rounded-lg"
            style={{
              maxWidth: '100%',
              maxHeight: '100%',
              cursor: tool === 'pen' ? 'crosshair' : 'cell',
              touchAction: 'none',
            }}
            onMouseDown={handlePointerDown}
            onMouseMove={handlePointerMove}
            onMouseUp={handlePointerUp}
            onMouseLeave={handlePointerUp}
            onTouchStart={handlePointerDown}
            onTouchMove={handlePointerMove}
            onTouchEnd={handlePointerUp}
          />
        </div>

        {/* Confirm button */}
        <button
          type="button"
          className="flex items-center justify-center gap-2 w-full py-2 rounded-xl text-sm font-semibold transition-all"
          style={{
            background: 'rgba(34,197,94,0.2)',
            color: '#86efac',
            border: '1px solid rgba(34,197,94,0.3)',
          }}
          onClick={handleConfirm}
          disabled={!canSubmit}
        >
          <Check size={15} />
          确认，使用草图生成
        </button>
      </div>

      <div className={`relative min-h-0 min-w-0 flex-col ${compact ? showChat ? 'flex flex-1' : 'hidden' : 'flex'}`}
        style={{ width: compact ? '100%' : sidebar.width }}>
        {!compact && <SidebarResizeHandle {...sidebar} className="reader-resize-handle !-left-3" label="调整手绘助手宽度" />}
        {!compact && <div className="pb-3 text-sm font-semibold text-token-primary">手绘助手</div>}
        <AiTranscript resetKey={messages.length} className="flex-1 min-h-0 overflow-y-auto py-2 space-y-3">
          {messages.length === 0 && (
            <div className="space-y-2 py-6 text-center text-sm text-token-secondary">
              <p>说说想画什么，生成的草图可以直接放到画布上。</p>
              <button type="button" className="min-h-11 hover:text-token-primary"
                onClick={() => setInputText('画一只坐在窗台上的猫')}>画一只坐在窗台上的猫</button>
            </div>
          )}

          {messages.map(msg => (
            <div key={msg.id}>
              <div className={msg.role === 'user' ? 'ai-question' : 'min-w-0'}>
                {msg.role === 'user' ? msg.content : msg.content
                  ? <AiAnswer text={msg.content} streaming={streaming && msg === messages.at(-1)} />
                  : <AiPending label="正在画草图" />}
                {/* Render-to-canvas button for ASCII blocks */}
                {msg.role === 'assistant' && msg.content && extractAsciiBlocks(msg.content).length > 0 && (
                  <div className="mt-2 pt-2" style={{ borderTop: '1px solid rgba(255,255,255,0.1)' }}>
                    {extractAsciiBlocks(msg.content).map((block, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className="flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium transition-all hover-bg-soft"
                        style={{
                          color: 'var(--accent-fg-success)',
                          border: '1px solid rgba(34,197,94,0.25)',
                          background: 'rgba(34,197,94,0.08)',
                        }}
                        onClick={() => { renderAsciiOnCanvas(block); setShowChat(false); }}
                      >
                        <Square size={10} />
                        渲染到画布{extractAsciiBlocks(msg.content).length > 1 ? ` #${idx + 1}` : ''}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}
        </AiTranscript>
        <AiComposer value={inputText} onChange={setInputText} onSubmit={sendMessage} placeholder="描述想画的内容"
          disabled={!inputText.trim()} busy={streaming} onStop={stopAnswer} stopLabel="停止接收" />
      </div>
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="手绘板"
      description="手绘草图或借助 AI 生成字符画参考，确认后作为底图生成图片"
      maxWidth={1160}
      contentStyle={{ height: 'min(86vh, 720px)' }}
      content={content}
    />
  );
}
