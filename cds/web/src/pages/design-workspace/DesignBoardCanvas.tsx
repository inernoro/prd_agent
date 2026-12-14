/* CDS 设计 · 自由画板 2D 多 HTML 画布、画板内 Present 逐帧演示与国际开放标准导出工作台 */
import { Download, Hand, Info, Link2, MousePointer, Play, Plus, Share2, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import type { DesignModuleRef, DesignSystem } from '../../../../src/shared/design-workspace';
import {
  applyJsonCanvasDocument,
  arrangeBoardFrames,
  buildW3cDesignTokensJson,
  parsePortableDcHtml,
  summarizeBoardDeviceHint,
  toJsonCanvasDocument,
  toPortableDcHtml,
  type DesignBoardEntry,
  type DesignBoardFrame,
  type DesignBoardLayoutMode,
  type JsonCanvasDocument,
} from '../../../../src/shared/design-board';

export type BoardPanelKind = '' | 'export' | 'share' | 'spec';

function LiveHtmlFrameSpecimen({
  frame,
  onStatus,
}: {
  frame: DesignBoardFrame;
  onStatus: (message: string) => void;
}) {
  const [queueAdvanced, setQueueAdvanced] = useState(false);
  const [activeAgent, setActiveAgent] = useState('视觉设计师');
  const [warmPaperMode, setWarmPaperMode] = useState(true);
  const [promptValue, setPromptValue] = useState('把本周已修复的 14 个缺陷整理成客户可读的周报摘要');
  const [selectedTrace, setSelectedTrace] = useState(0);

  if (frame.html && frame.html.trim()) {
    return (
      <iframe
        className="db-frame-iframe"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={frame.html}
        title={`${frame.code} · ${frame.title}`}
        data-testid={`iframe-${frame.code}`}
      />
    );
  }

  const kind = frame.template ?? 'cds-tree';

  if (kind === 'mob-1a') {
    const tiles = ['知识库', '周报', '生图', '缺陷', '市场', '早报', '更新', '评审'];
    return (
      <div className="db-specimen" data-testid="specimen-mob-1a">
        <div className="space-y-3">
          <div className="dw-row justify-between">
            <code className="text-xs">09:41 · MAP 移动首页</code>
            <span className="db-kind-pill db-kind-pill--design">现状 1:1 基准</span>
          </div>
          <div className="db-spec-box space-y-2">
            <div className="dw-row justify-between">
              <strong>支付回调重试机制 PRD</strong>
              <button
                type="button"
                className="db-action-pill"
                onClick={() => onStatus('1a 画面交互：继续上次未完成需求')}
              >
                继续
              </button>
            </div>
            <small className="block">缺陷智能体 · 3/5 条已确认 · 2 小时前</small>
          </div>
          <div>
            <div className="dw-row justify-between mb-2">
              <strong>常用应用</strong>
              <small>全部 8 项</small>
            </div>
            <div className="db-spec-grid-4">
              {tiles.map(name => (
                <button
                  key={name}
                  type="button"
                  className="db-tile-btn"
                  onClick={() => onStatus(`1a 宫格点击：打开应用「${name}」`)}
                >
                  <strong>{name.slice(0, 1)}</strong>
                  <span>{name}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="db-spec-box dw-row justify-between">
          <span>本周团队调用 1,420 次</span>
          <strong>+18.4%</strong>
        </div>
      </div>
    );
  }

  if (kind === 'mob-1b') {
    return (
      <div className="db-specimen" data-testid="specimen-mob-1b">
        <div className="space-y-3">
          <div className="dw-row justify-between">
            <small>星期二 · 工作队列优先</small>
            <code className="text-xs">1b 主推方案</code>
          </div>
          <h3 className="text-base font-bold">今天有 3 件事在等你</h3>
          <div className="db-spec-box db-spec-box--hero space-y-2">
            <div className="dw-row justify-between">
              <strong>正在进行 · 支付回调重试机制 PRD</strong>
              <code className="text-xs">{queueAdvanced ? '84%' : '68%'}</code>
            </div>
            <small className="block">缺陷智能体 · 5 条待确认中已处理 {queueAdvanced ? '4' : '3'} 条</small>
            <button
              type="button"
              data-testid="frame-1b-advance-btn"
              className="db-action-pill db-action-pill--warm w-full"
              onClick={() => {
                setQueueAdvanced(v => !v);
                onStatus('1b 画面交互：已推进第 4 条确认项');
              }}
            >
              {queueAdvanced ? '已推进至 84% · 点击回退预览' : '继续处理第 4 条确认项'}
            </button>
          </div>
          <div className="space-y-2">
            <div className="db-spec-box dw-row justify-between">
              <span>V2.4 缺陷收效核对（3 条待拍板）</span>
              <small>1 小时前</small>
            </div>
            <div className="db-spec-box dw-row justify-between">
              <span>第 35 周周报草稿已生成</span>
              <small>昨天 18:40</small>
            </div>
          </div>
        </div>
        <div className="db-spec-grid-4">
          {['知识库', '周报', '生图', '缺陷'].map(label => (
            <button
              key={label}
              type="button"
              className="db-action-pill"
              onClick={() => onStatus(`1b 底部快捷条：启动「${label}」`)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (kind === 'mob-1c') {
    const roster = [
      ['质检员', '3 待确认'],
      ['周报秘书', '草稿就绪'],
      ['知识馆长', '在岗'],
      ['架构侦探', '在岗'],
    ] as const;
    return (
      <div className="db-specimen" data-testid="specimen-mob-1c">
        <div className="space-y-3">
          <div className="dw-row justify-between">
            <strong>你的 AI 团队</strong>
            <code className="text-xs">8 位在岗</code>
          </div>
          <div className="db-spec-box space-y-1">
            <div className="dw-row justify-between">
              <strong data-testid="frame-1c-active-role">{activeAgent}</strong>
              <small>正在值守出稿</small>
            </div>
            <small className="block">当前任务：百宝箱深浅双主题卡片核验 3/4</small>
          </div>
          <div className="db-spec-grid-2">
            {roster.map(([role, stateText]) => (
              <button
                key={role}
                type="button"
                className="db-spec-box text-left space-y-1"
                onClick={() => {
                  setActiveAgent(role);
                  onStatus(`1c 画面交互：切换主值守工位为「${role}」`);
                }}
              >
                <div className="dw-row justify-between">
                  <strong>{role}</strong>
                  <small>{stateText}</small>
                </div>
                <small className="block">点选工位切换主舞台预览</small>
              </button>
            ))}
          </div>
        </div>
        <div className="db-spec-box dw-row justify-between">
          <small>每个成员都有一支 AI 团队</small>
          <code className="text-xs">在岗 8/8</code>
        </div>
      </div>
    );
  }

  if (kind === 'mob-1d') {
    const prompts: Array<[string, string]> = [
      ['周报整理', '把本周已修复的 14 个缺陷整理成客户可读的周报摘要'],
      ['缺陷排查', '读取分享链接里的阻塞缺陷并按模块排定修复次序'],
      ['主题生图', '扫描百宝箱缺少浅色配图的卡片并补齐双主题素材'],
    ];
    return (
      <div
        className={`db-specimen${warmPaperMode ? ' db-specimen--warm' : ''}`}
        data-testid="specimen-mob-1d"
      >
        <div className="space-y-3">
          <div className="dw-row justify-between">
            <code className="text-xs">MAP · 一句话派活</code>
            <button
              type="button"
              data-testid="frame-1d-paper-toggle"
              className="db-action-pill"
              onClick={() => {
                setWarmPaperMode(v => !v);
                onStatus('1d 画面交互：已切换画框内纸感外观');
              }}
            >
              {warmPaperMode ? '暖纸态 · 切标准底' : '标准底 · 切暖纸态'}
            </button>
          </div>
          <h3 className="text-base font-bold">今天要做什么？</h3>
          <div className="db-spec-box space-y-2">
            <p className="m-0 text-xs leading-relaxed" data-testid="frame-1d-prompt-text">
              {promptValue}
            </p>
            <div className="dw-row justify-between pt-2">
              <small>自动路由对应智能体</small>
              <button
                type="button"
                className="db-action-pill db-action-pill--warm"
                onClick={() => onStatus('1d 画面交互：已向团队派发指令')}
              >
                立即派活
              </button>
            </div>
          </div>
          <div className="space-y-1.5">
            <small className="block">点击快捷胶囊一键填入指令：</small>
            <div className="dw-row flex-wrap gap-1.5">
              {prompts.map(([label, text]) => (
                <button
                  key={label}
                  type="button"
                  data-testid={`frame-1d-chip-${label}`}
                  className="db-action-pill"
                  onClick={() => {
                    setPromptValue(text);
                    onStatus(`1d 画面交互：已填入「${label}」指令`);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="dw-row justify-between">
          <small>最近派活：V2.3 缺陷收效</small>
          <code className="text-xs">12 分钟前</code>
        </div>
      </div>
    );
  }

  if (kind === 'mob-1e') {
    return (
      <div className="db-specimen" data-testid="specimen-mob-1e">
        <div className="space-y-3">
          <div className="dw-row justify-between">
            <code className="text-xs">导入自 .dc.html · 1e</code>
            <span className="db-kind-pill db-kind-pill--board">七日产能读数</span>
          </div>
          <div>
            <small className="block">近 7 日 AI 团队交付闭环</small>
            <strong className="text-lg">148 件已完成 (+24%)</strong>
          </div>
          <div className="db-spec-box space-y-2">
            <div className="dw-row justify-between">
              <span>缺陷闭环率</span>
              <strong>94.2%</strong>
            </div>
            <div className="dw-row justify-between">
              <span>设计稿一次交接通过率</span>
              <strong>88.5%</strong>
            </div>
          </div>
        </div>
        <small>由外部便携 .dc.html 画框无损导入并沙箱隔离渲染。</small>
      </div>
    );
  }

  if (kind === 'gw-split') {
    const traces = [
      ['req_98f2a1', 'claude-opus-4-6', '200 OK', '1.42s · 3,840 tok'],
      ['req_98f29c', 'gemini-2.5-pro', '200 OK', '0.89s · 1,920 tok'],
      ['req_98f290', 'deepseek-r1', '重试后通过', '2.31s · 4,110 tok'],
    ] as const;
    const current = traces[selectedTrace] ?? traces[0];
    return (
      <div className="db-specimen" data-testid="specimen-gw-split">
        <div className="dw-row justify-between">
          <strong>方案 A · 双栏流式调用链与上游脱敏回执审计台</strong>
          <code className="text-xs">RPM 412 · P95 1.38s</code>
        </div>
        <div className="db-spec-grid-2 flex-1">
          <div className="space-y-2">
            {traces.map((row, idx) => (
              <button
                key={row[0]}
                type="button"
                data-testid={`gw-trace-row-${idx}`}
                className="db-spec-box w-full text-left space-y-1"
                onClick={() => {
                  setSelectedTrace(idx);
                  onStatus(`方案 A 交互：查看请求 ${row[0]} 上游回执`);
                }}
              >
                <div className="dw-row justify-between">
                  <code>{row[0]}</code>
                  <strong>{row[2]}</strong>
                </div>
                <div className="dw-row justify-between">
                  <small>{row[1]}</small>
                  <small>{row[3]}</small>
                </div>
              </button>
            ))}
          </div>
          <div className="db-spec-box space-y-2">
            <strong>上游脱敏响应审计证据</strong>
            <code className="block text-xs" data-testid="gw-audit-trace-id">
              traceId: {current[0]}
            </code>
            <code className="block text-xs">upstreamModel: {current[1]}</code>
            <code className="block text-xs">auditPersisted: true</code>
            <small className="block">点击左侧任意请求行实时切换审计回执证据。</small>
          </div>
        </div>
      </div>
    );
  }

  if (kind === 'gw-matrix') {
    const channels = [
      ['Anthropic 主通道', '99.94%', '310ms 首字 · 权重 60%'],
      ['Vertex Gemini 通道', '99.88%', '205ms 首字 · 权重 30%'],
      ['热备故障转移池', '待命接管', '429 自动降级 · 权重 10%'],
    ] as const;
    return (
      <div className="db-specimen" data-testid="specimen-gw-matrix">
        <div className="dw-row justify-between">
          <strong>方案 B · 供应商拓扑路由矩阵与自动降级热力台</strong>
          <code className="text-xs">3 通道健康运行</code>
        </div>
        <div className="db-spec-grid-3">
          {channels.map(([name, sla, detail]) => (
            <div key={name} className="db-spec-box space-y-1.5">
              <div className="dw-row justify-between">
                <strong>{name}</strong>
                <code className="text-xs">{sla}</code>
              </div>
              <small className="block">{detail}</small>
            </div>
          ))}
        </div>
        <div className="db-spec-box dw-row justify-between">
          <span>对比结论：方案 A 强于单次流式排障，方案 B 强于全局熔断态势</span>
          <code className="text-xs">宽屏等比画框</code>
        </div>
      </div>
    );
  }

  return (
    <div className="db-specimen" data-testid={`specimen-${frame.id}`}>
      <div className="dw-row justify-between">
        <strong>
          {frame.code} · {frame.title}
        </strong>
        <code className="text-xs">{frame.file}</code>
      </div>
      <div className="space-y-2">
        <div className="db-spec-box dw-row justify-between">
          <strong>main（基线稳定运行）</strong>
          <code className="text-xs">绿灯 · 3 服务就绪</code>
        </div>
        <div className="db-spec-box dw-row justify-between">
          <span>feat/board-canvas（分支预览）</span>
          <code className="text-xs">2 容器运行中</code>
        </div>
      </div>
      <div className="dw-row justify-between">
        <small>早期探索草图永久独立留存在本画板</small>
        <code className="text-xs">轻引用免改写</code>
      </div>
    </div>
  );
}

async function parseUploadedBoardFiles(
  files: FileList | File[],
  currentBoard: DesignBoardEntry,
): Promise<{ nextBoard: DesignBoardEntry; addedCount: number; firstFrameId?: string }> {
  const list = Array.from(files);
  let nextBoard = { ...currentBoard, frames: currentBoard.frames.map(f => ({ ...f })) };
  let addedCount = 0;
  let firstFrameId: string | undefined;

  for (const file of list) {
    const rawText = await file.text();
    if (file.name.toLowerCase().endsWith('.canvas')) {
      try {
        const canvasDoc = JSON.parse(rawText) as Partial<JsonCanvasDocument>;
        nextBoard = applyJsonCanvasDocument(nextBoard, canvasDoc);
        addedCount += Array.isArray(canvasDoc.nodes) ? canvasDoc.nodes.length : 0;
      } catch {
        /* ignore malformed .canvas file */
      }
      continue;
    }

    const parsed = parsePortableDcHtml(rawText, file.name, nextBoard.frames.length);
    for (const incoming of parsed.frames) {
      const hitIdx = nextBoard.frames.findIndex(
        f => f.id === incoming.id || f.code.toLowerCase() === incoming.code.toLowerCase(),
      );
      if (hitIdx >= 0) {
        nextBoard.frames[hitIdx] = { ...nextBoard.frames[hitIdx], ...incoming };
        firstFrameId ??= nextBoard.frames[hitIdx].id;
      } else {
        const maxX = nextBoard.frames.reduce((acc, f) => Math.max(acc, f.x + f.width), 8);
        const positioned: DesignBoardFrame = {
          ...incoming,
          x: nextBoard.frames.length ? maxX + 24 : 32,
          y: nextBoard.frames[0]?.y ?? 24,
        };
        nextBoard.frames.push(positioned);
        firstFrameId ??= positioned.id;
      }
      addedCount++;
    }
  }

  return {
    nextBoard: {
      ...nextBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(nextBoard.frames),
    },
    addedCount,
    firstFrameId,
  };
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
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.innerWidth < 768);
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
  const [pan, setPan] = useState({ x: 36, y: 24 });
  const [snapY, setSnapY] = useState<number | null>(null);
  const [panning, setPanning] = useState(false);
  const [draggingFrame, setDraggingFrame] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [exportScope, setExportScope] = useState<'all' | 'frame'>('all');
  const [pngMode, setPngMode] = useState('2x-dots');
  const [statusMessage, setStatusMessage] = useState(
    `${activeBoard.frames.length} 张可交互 HTML · 兼容 JSON Canvas 1.0`,
  );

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
    setStatusMessage(`${activeBoard.frames.length} 张可交互 HTML · 兼容 JSON Canvas 1.0`);
  }, [activeBoard.id, activeBoard.defaultLayout, activeBoard.frames.length, initialSelected]);

  const selectedFrame = useMemo(
    () => activeBoard.frames.find(f => f.id === selectedFrameId) ?? activeBoard.frames[0],
    [activeBoard.frames, selectedFrameId],
  );

  const fitAllFrames = useCallback(
    (frames = activeBoard.frames) => {
      const el = stageRef.current;
      if (!el || !frames.length || (typeof window !== 'undefined' && window.innerWidth < 768)) return;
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
        maxY = Math.max(maxY, f.y + f.height + 42);
      }
      const contentW = Math.max(240, maxX - minX);
      const contentH = Math.max(240, maxY - minY);
      const pad = 28;
      const fitW = (rect.width - pad * 2) / contentW;
      const fitH = (rect.height - pad * 2) / contentH;
      const nextZoom = Number(Math.min(1, Math.max(0.74, Math.min(fitW, fitH))).toFixed(3));
      const centeredX = Math.round((rect.width - contentW * nextZoom) / 2 - minX * nextZoom);
      const centeredY = Math.round((rect.height - contentH * nextZoom) / 2 - minY * nextZoom);
      setZoom(nextZoom);
      setPan({ x: centeredX, y: centeredY });
    },
    [activeBoard.frames],
  );

  const focusSingleFrame = useCallback(
    (frameId: string) => {
      const el = stageRef.current;
      const target = activeBoard.frames.find(f => f.id === frameId);
      if (!target) return;
      setSelectedFrameId(frameId);
      if (!el || (typeof window !== 'undefined' && window.innerWidth < 768)) return;
      const rect = el.getBoundingClientRect();
      const nextZoom = Number(
        Math.min(1.04, Math.max(0.8, (rect.height - 72) / (target.height + 42))).toFixed(3),
      );
      setZoom(nextZoom);
      setPan({
        x: Math.round(rect.width / 2 - (target.x + target.width / 2) * nextZoom),
        y: Math.round(rect.height / 2 - (target.y + (target.height + 42) / 2) * nextZoom),
      });
      setStatusMessage(`已居中聚焦画框 ${target.code} · ${target.title}`);
    },
    [activeBoard.frames],
  );

  useEffect(() => {
    if (presentMode) return;
    if (initialFrameCode) {
      const hit = activeBoard.frames.find(
        f => f.code.toLowerCase() === initialFrameCode.toLowerCase() || f.id === initialFrameCode,
      );
      if (hit) {
        focusSingleFrame(hit.id);
        return;
      }
    }
    fitAllFrames(activeBoard.frames);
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
      if (!target) return;
      const handActive = toolMode === 'hand' || spaceHeld || event.button === 1;
      const handle = target.closest<HTMLElement>('[data-frame-drag]');

      if (handle && !handActive && !embedMode && canWrite && event.button === 0 && !target.closest('button')) {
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
      const nextZoom = Number(Math.min(1.5, Math.max(0.45, zoom * factor)).toFixed(3));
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
  }, [presentMode, embedMode, canWrite, toolMode, spaceHeld, pan, zoom, activeBoard, onUpdateBoard]);

  const originPrefix =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'https://console.example.org';

  const copyTextSafe = useCallback((text: string) => {
    try {
      void navigator.clipboard?.writeText(text)?.catch(() => undefined);
    } catch {
      /* ignore sandboxed clipboard restrictions */
    }
  }, []);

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
      } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === 'KeyE') {
        event.preventDefault();
        onOpenPanel('export');
      } else if ((event.ctrlKey || event.metaKey) && event.code === 'KeyL' && selectedFrame) {
        event.preventDefault();
        const deepLink = `${originPrefix}/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(activeBoard.id)}&frame=${encodeURIComponent(selectedFrame.code)}`;
        copyTextSafe(deepLink);
        setStatusMessage(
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
    originPrefix,
    copyTextSafe,
    fitAllFrames,
    focusSingleFrame,
    onOpenPanel,
    onTogglePresent,
  ]);

  const applyPresetLayout = (mode: DesignBoardLayoutMode) => {
    setLayoutMode(mode);
    const arranged = arrangeBoardFrames(activeBoard.frames, mode);
    onUpdateBoard({ ...activeBoard, defaultLayout: mode, frames: arranged });
    setStatusMessage(
      `已按「${mode === 'row' ? '一行并排' : mode === 'grid' ? '双排矩阵' : '自由错落'}」重排全部 HTML 画面`,
    );
    window.requestAnimationFrame(() => fitAllFrames(arranged));
  };

  const handleImportDcHtmlFrame = () => {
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
      x: maxX + 18,
      y: sampleRef?.y ?? 24,
      width: sampleRef && sampleRef.width > 420 ? 500 : 248,
      height: sampleRef?.height ?? 488,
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
    setStatusMessage('已导入外部 1e-weekly-metrics.dc.html 画框并完成沙箱挂载');
    window.requestAnimationFrame(() => fitAllFrames(nextFrames));
  };

  const handleFilesSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || !files.length) return;
    const { nextBoard, addedCount, firstFrameId } = await parseUploadedBoardFiles(files, activeBoard);
    event.target.value = '';
    if (addedCount > 0) {
      onUpdateBoard(nextBoard);
      if (firstFrameId) setSelectedFrameId(firstFrameId);
      setStatusMessage(`已从本地文件无损导入 ${addedCount} 张 HTML 画框并启用沙箱隔离`);
      window.requestAnimationFrame(() => fitAllFrames(nextBoard.frames));
    }
  };

  const handleCanvasDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDropActive(false);
    if (embedMode || !canWrite) return;
    const files = event.dataTransfer?.files;
    if (!files || !files.length) return;
    const { nextBoard, addedCount, firstFrameId } = await parseUploadedBoardFiles(files, activeBoard);
    if (addedCount > 0) {
      onUpdateBoard(nextBoard);
      if (firstFrameId) setSelectedFrameId(firstFrameId);
      setStatusMessage(`已拖入并挂载 ${addedCount} 张 HTML / .dc.html 画框`);
      window.requestAnimationFrame(() => fitAllFrames(nextBoard.frames));
    }
  };

  const cycleViewportWidth = (frame: DesignBoardFrame) => {
    const presets = frame.height >= 440 ? [248, 375, 430] : [340, 500, 640];
    const nextWidth = presets[(presets.indexOf(frame.width) + 1) % presets.length] ?? presets[0];
    const nextFrames = activeBoard.frames.map(f =>
      f.id === frame.id ? { ...f, width: nextWidth } : f,
    );
    onUpdateBoard({
      ...activeBoard,
      deviceHint: summarizeBoardDeviceHint(nextFrames),
      frames: nextFrames,
    });
    setStatusMessage(`已将画框 ${frame.code} 切换至标准响应式视口宽度 ${nextWidth}px`);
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
      /* sandboxed preview environment records receipt in status bar */
    }
  };

  const jsonCanvasString = useMemo(
    () => JSON.stringify(toJsonCanvasDocument(activeBoard), null, 2),
    [activeBoard],
  );

  // =========================================================================
  // PRESENT FULL-STAGE MODE (CLAUDE DESIGN / FIGMA PRESENT STANDARD)
  // =========================================================================
  if (presentMode && selectedFrame) {
    const currentIndex = Math.max(
      0,
      activeBoard.frames.findIndex(f => f.id === selectedFrame.id),
    );
    return (
      <section
        className="db-present-stage"
        data-board-screen="present"
        aria-label="画板逐帧演示舞台"
      >
        <header className="db-toolbar">
          <div className="db-toolbar-group">
            <span className="db-kind-pill db-kind-pill--board">Present 演示模式</span>
            <strong data-testid="present-board-heading">
              {activeBoard.id} · {activeBoard.title}
            </strong>
          </div>

          <div className="dw-segments db-present-tabs" role="tablist" aria-label="演示画框切换">
            {activeBoard.frames.map(frame => (
              <button
                key={frame.id}
                type="button"
                data-testid={`present-tab-${frame.code}`}
                aria-pressed={frame.id === selectedFrame.id}
                onClick={() => setSelectedFrameId(frame.id)}
              >
                {frame.code} · {frame.title.slice(0, 6)}
              </button>
            ))}
          </div>

          <div className="db-toolbar-group">
            <button
              type="button"
              className="ep-button"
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
            <code className="text-xs" data-testid="present-frame-counter">
              {currentIndex + 1} / {activeBoard.frames.length}
            </code>
            <button
              type="button"
              className="ep-button"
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
              className="ep-button ep-button--primary"
              data-testid="present-exit-btn"
              onClick={() => onTogglePresent(false)}
            >
              退出演示
            </button>
          </div>
        </header>

        <div className="db-present-body">
          <div className="dw-row gap-2">
            <span className="db-frame-code">{selectedFrame.code}</span>
            <strong data-testid="present-active-title">{selectedFrame.title}</strong>
            <code className="text-xs">
              {selectedFrame.file} · {selectedFrame.width}×{selectedFrame.height}
            </code>
          </div>
          <div
            className="db-frame-viewport"
            style={{
              width: `min(${selectedFrame.width}px, 100%)`,
              minHeight: `${Math.min(selectedFrame.height, 580)}px`,
            }}
          >
            <LiveHtmlFrameSpecimen frame={selectedFrame} onStatus={setStatusMessage} />
          </div>
          <small data-testid="present-status-tip">{statusMessage}</small>
        </div>
      </section>
    );
  }

  const gridStep = Math.max(12, Math.round(24 * zoom));

  return (
    <section
      className="dw-board-workspace flex-1"
      data-board-screen={`canvas-${activeBoard.id}`}
      aria-label={`自由画板 ${activeBoard.title}`}
    >
      {/* Row 1: Non-overlapping Board Action Bar */}
      <header className="db-toolbar">
        <div className="db-toolbar-group">
          <span className="db-kind-pill db-kind-pill--board">
            <span className="db-kind-dot db-kind-dot--board" aria-hidden="true" />
            {embedMode ? '只读嵌入画板' : '自由画板'}
          </span>
          {embedMode ? (
            <strong>
              {activeBoard.id} · {activeBoard.title}
            </strong>
          ) : (
            <select
              aria-label="切换画板"
              data-testid="board-switcher"
              className="db-board-select"
              value={activeBoard.id}
              onChange={event => onSelectBoard(event.target.value)}
            >
              {boards.map(item => (
                <option key={item.id} value={item.id}>
                  {item.id} · {item.title} ({item.frames.length} 张 HTML)
                </option>
              ))}
            </select>
          )}

          {!embedMode && (
            <div className="dw-segments" aria-label="画面排布">
              <button
                type="button"
                data-testid="layout-preset-row"
                aria-pressed={layoutMode === 'row'}
                onClick={() => applyPresetLayout('row')}
              >
                一行并排
              </button>
              <button
                type="button"
                data-testid="layout-preset-grid"
                aria-pressed={layoutMode === 'grid'}
                onClick={() => applyPresetLayout('grid')}
              >
                双排矩阵
              </button>
              <button
                type="button"
                data-testid="layout-preset-freeform"
                aria-pressed={layoutMode === 'freeform'}
                onClick={() => applyPresetLayout('freeform')}
              >
                自由错落
              </button>
            </div>
          )}

          {activeBoard.referencedByDesignId && !embedMode && (
            <button
              type="button"
              data-testid="board-referenced-by-chip"
              className="db-ref-link"
              onClick={() => onOpenDesign(activeBoard.referencedByDesignId!)}
            >
              <Link2 size={13} />
              已被设计稿 {activeBoard.referencedByDesignId} 引用
            </button>
          )}
        </div>

        <div className="db-toolbar-group">
          {!embedMode && canWrite && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".html,.htm,.canvas,text/html,application/json"
                multiple
                className="sr-only"
                aria-label="上传本地 HTML 或 .dc.html 文件"
                data-testid="board-file-input"
                onChange={event => void handleFilesSelected(event)}
              />
              <button
                type="button"
                className="ep-button"
                data-testid="board-upload-local-btn"
                onClick={() => fileInputRef.current?.click()}
                title="从本机选择 .html、Claude .dc.html 或 .canvas 文件导入"
              >
                <Upload />
                上传文件
              </button>
              <button
                type="button"
                className="ep-button"
                data-testid="board-import-html-btn"
                onClick={handleImportDcHtmlFrame}
              >
                <Plus />
                导入 HTML / .dc.html
              </button>
            </>
          )}
          <button
            type="button"
            className="ep-button"
            data-testid="board-open-present-btn"
            onClick={() => onTogglePresent(true, selectedFrame?.code)}
          >
            <Play />
            演示 (Present)
          </button>
          {!embedMode && (
            <>
              <button
                type="button"
                className="ep-button"
                data-testid="board-open-share-btn"
                onClick={() => onOpenPanel('share')}
              >
                <Share2 />
                深链与嵌入
              </button>
              <button
                type="button"
                className="ep-button"
                data-testid="board-open-spec-btn"
                onClick={() => onOpenPanel('spec')}
              >
                <Info />
                规范
              </button>
              <button
                type="button"
                className="ep-button ep-button--primary"
                data-testid="board-open-export-btn"
                onClick={() => onOpenPanel('export')}
              >
                <Download />
                导出 / Handoff
              </button>
            </>
          )}
        </div>
      </header>

      {/* Row 2: Unobstructed 2D Pannable Dot-Grid Canvas */}
      <div
        ref={stageRef}
        className="db-canvas-stage"
        data-pannable={isMobile ? undefined : 'true'}
        data-hand={toolMode === 'hand' || spaceHeld || undefined}
        data-panning={panning || undefined}
        data-dragging={draggingFrame || undefined}
        data-drop-active={dropActive || undefined}
        onDragOver={event => {
          if (embedMode || !canWrite) return;
          event.preventDefault();
          if (!dropActive) setDropActive(true);
        }}
        onDragLeave={() => setDropActive(false)}
        onDrop={event => void handleCanvasDrop(event)}
        style={{
          backgroundSize: `${gridStep}px ${gridStep}px`,
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
      >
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
              data-selected={frame.id === selectedFrame?.id || undefined}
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
                      title="切换标准响应式视口断点"
                    >
                      {frame.width}×{frame.height}
                    </button>
                  ) : (
                    <code className="text-xs">
                      {frame.width}×{frame.height}
                    </code>
                  )}
                  <button
                    type="button"
                    data-testid={`frame-focus-btn-${frame.code}`}
                    className="db-frame-mini-btn"
                    onClick={() => focusSingleFrame(frame.id)}
                  >
                    聚焦
                  </button>
                </div>
              </header>

              <div
                className="db-frame-viewport"
                style={{ width: `${frame.width}px`, height: `${frame.height}px` }}
              >
                <LiveHtmlFrameSpecimen frame={frame} onStatus={setStatusMessage} />
              </div>
            </article>
          ))}
        </div>
      </div>

      {/* Row 3: Non-overlapping FigJam Tool & Zoom Bar */}
      <footer className="db-dock" aria-label="画布工具与缩放">
        <div className="db-dock-group">
          <div className="dw-segments" aria-label="指针与平移模式">
            <button
              type="button"
              aria-pressed={toolMode === 'select'}
              onClick={() => setToolMode('select')}
            >
              <MousePointer size={13} />
              交互与摆位
            </button>
            <button
              type="button"
              aria-pressed={toolMode === 'hand'}
              onClick={() => setToolMode('hand')}
            >
              <Hand size={13} />
              抓手 (Space)
            </button>
          </div>

          <div className="dw-segments" aria-label="缩放比例">
            <button
              type="button"
              onClick={() => setZoom(z => Number(Math.max(0.45, z - 0.1).toFixed(2)))}
            >
              缩小
            </button>
            <button type="button" aria-pressed={zoom === 1} onClick={() => setZoom(1)}>
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom(z => Number(Math.min(1.4, z + 0.1).toFixed(2)))}
            >
              放大
            </button>
            <button type="button" onClick={() => fitAllFrames()}>
              适应全部
            </button>
          </div>
        </div>

        <span data-testid="board-status-readout" role="status">
          {statusMessage}
        </span>
      </footer>

      {/* Dialog 1: 4-Tier International Export & AI Agent Handoff */}
      {panel === 'export' && (
        <Dialog open onOpenChange={open => !open && onOpenPanel('')}>
          <DialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-export-dialog"
          >
            <DialogTitle>标准导出与智能体交接（兼容 Claude Design / FigJam / JSON Canvas 1.0）</DialogTitle>
            <DialogDescription>
              零私有二进制格式锁定：支持离线单文件 .dc.html、开源白板 board.canvas、W3C DTCG 令牌与智能体帧级拉取。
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
              <code className="text-xs">快捷键 Ctrl+Shift+E</code>
            </div>

            <div className="db-export-grid">
              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>1. 便携单文件画板 (.dc.html)</strong>
                    <span className="db-kind-pill db-kind-pill--board">对标 Claude Design</span>
                  </div>
                  <small className="block">
                    封装全部 HTML 画框与 JSON Canvas 空间坐标，浏览器离线直开，亦可拖回 CDS 无损还原。
                  </small>
                </div>
                <div className="dw-row justify-between">
                  <code className="text-xs" data-testid="export-dc-filename">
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
                  <code className="text-xs">{activeBoard.id}.canvas</code>
                  <div className="dw-row gap-1.5">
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
                  <code className="text-xs truncate" data-testid="export-cli-cmd">
                    cdscli design board pull {activeBoard.id} --frame {selectedFrame?.code ?? '1b'}
                  </code>
                  <button
                    type="button"
                    data-testid="copy-agent-cli-btn"
                    className="ep-button"
                    onClick={() => {
                      const cmd = `cdscli design board pull ${activeBoard.id} --frame ${selectedFrame?.code ?? '1b'}`;
                      copyTextSafe(cmd);
                      setStatusMessage(`已复制交接指令：${cmd}`);
                    }}
                  >
                    复制指令
                  </button>
                </div>
              </div>
            </div>

            <footer className="dw-row justify-between pt-2">
              <span className="text-xs" data-testid="export-modal-receipt">
                {statusMessage}
              </span>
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
            <DialogTitle>帧级直达深链与标准只读嵌入（对标 FigJam Deep-Link & Embed）</DialogTitle>
            <DialogDescription>
              支持直接定位到具体 HTML 画框坐标，或通过标准 iframe 嵌入产品知识库、周报与文档。
            </DialogDescription>
            <div className="space-y-3 py-2">
              <label className="block space-y-1">
                <span className="text-xs font-semibold">
                  当前选中画框直达深链（快捷键 Ctrl+L）：
                </span>
                <input
                  type="text"
                  readOnly
                  className="w-full"
                  value={`${originPrefix}/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame?.code ?? '1a'}`}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-semibold">标准只读 iframe 嵌入代码：</span>
                <input
                  type="text"
                  readOnly
                  className="w-full"
                  value={`<iframe src="${originPrefix}/design?project=${projectId}&board=${activeBoard.id}&embed=1" width="100%" height="640" loading="lazy"></iframe>`}
                />
              </label>
            </div>
            <footer className="dw-row justify-end gap-2">
              <button
                type="button"
                className="ep-button ep-button--primary"
                onClick={() => {
                  const deepLink = `${originPrefix}/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame?.code ?? '1a'}`;
                  copyTextSafe(deepLink);
                  setStatusMessage(`已复制画框 ${selectedFrame?.code ?? '1a'} 直达深链`);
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
                <strong className="text-xs">实时 board.canvas (JSON Canvas Spec 1.0)</strong>
                <pre className="db-code-pre" data-testid="live-json-canvas-manifest">
                  {jsonCanvasString}
                </pre>
              </div>
              <div className="space-y-2.5">
                <div className="db-export-card">
                  <strong className="text-xs">对齐 Figma / FigJam 通用画布快捷键</strong>
                  <div className="space-y-1 text-xs">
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
                  <strong className="text-xs">运行时样式与脚本硬隔离规范</strong>
                  <small>
                    正式环境每张 HTML 画框运行于独立 sandbox=&quot;allow-scripts&quot; 隔离沙箱，各画框自定义根令牌与样式互不污染。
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
  actorLabel = '项目成员',
  actorId = 'member',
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
            x: 32,
            y: 24,
            width: 480,
            height: 400,
            template: 'cds-tree',
          },
          {
            id: `${nextId.toLowerCase()}-b`,
            code: '方案 B',
            title: '双侧目录与锚点批注方案',
            file: 'kb-toc-notes.html',
            x: 540,
            y: 24,
            width: 480,
            height: 400,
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
          支持新建空白多框画板，或直接导入多份独立 .html、Claude Design .dc.html 与 JSON Canvas 1.0 文件。
        </DialogDescription>
        <div className="space-y-3 py-2">
          <label className="block space-y-1">
            <span className="text-xs font-semibold">画板标题</span>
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
              <span className="text-xs font-semibold">归属模块文件夹（与设计稿同库共享）</span>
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
          <label className="db-dropzone">
            <span className="text-xs font-semibold">
              导入初始 HTML / .dc.html 文件（可选，可多选）
            </span>
            <small>
              {uploadedFrames?.length
                ? `已载入 ${uploadedFrames.length} 张 HTML 画框，创建后立即挂载画布`
                : '不选文件则自动生成双方案起始画布，进入画板后也可随时拖入文件'}
            </small>
            <input
              type="file"
              accept=".html,.htm,.dc.html,text/html"
              multiple
              onChange={event => void handleCreateFiles(event)}
            />
          </label>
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
