import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, ExternalLink, Columns2, Layers, SlidersHorizontal, ShieldCheck } from 'lucide-react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { apiRequest } from '@/lib/api';
import { useTheme } from '@/lib/theme';
import type { DesignEntry, DesignRequirement, DesignVersion } from '../../../../src/shared/design-workspace';
import type {
  DesignFidelityDeviation,
  DesignFidelityDimension,
  DesignFidelityDrift,
  DesignFidelityReport,
  DesignSourceAnchor,
} from '../../../../src/shared/design-fidelity';
import type { DesignBoardEntry } from '../../../../src/shared/design-board';
import { resolveBoardFrameSrcDoc } from '../../../../src/shared/design-board';
import { designArtifact, designPath } from './design-ui';

const DIMENSION_LABELS: Record<DesignFidelityDimension, string> = {
  layout: '结构布局',
  copy: '标题与按钮',
  palette: '配色主题',
  borders: '无横线边界',
  visual: '视觉像素',
};

type CompareMode = 'swipe' | 'overlay' | 'pair';

function ScaledFrameContainer({
  width,
  height,
  children,
}: {
  width: number;
  height: number;
  children: (scale: number) => JSX.Element;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0 && width > 0) setScale(w / width);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [width]);

  return (
    <div
      ref={hostRef}
      className="dw-fid-scaled-host"
      style={{ aspectRatio: `${width} / ${height}` }}
    >
      {children(scale)}
    </div>
  );
}

function ScaledDraftFrame({
  html,
  width,
  height,
  title,
  interactive = false,
}: {
  html: string;
  width: number;
  height: number;
  title: string;
  interactive?: boolean;
}) {
  return (
    <ScaledFrameContainer width={width} height={height}>
      {scale => (
        <iframe
          title={title}
          sandbox="allow-scripts"
          srcDoc={html}
          className="dw-fid-scaled-iframe"
          style={{
            width: `${width}px`,
            height: `${height}px`,
            transform: `scale(${scale})`,
            pointerEvents: interactive ? 'auto' : 'none',
          }}
        />
      )}
    </ScaledFrameContainer>
  );
}

function CandidateSurface({
  mode,
  renderSrc,
  prototypeSrc,
  candidateHtml,
  width,
  height,
  title,
  interactive = false,
}: {
  mode: 'render' | 'prototype';
  renderSrc?: string;
  prototypeSrc?: string;
  candidateHtml?: string;
  width: number;
  height: number;
  title: string;
  interactive?: boolean;
}) {
  if (candidateHtml) {
    return (
      <ScaledDraftFrame
        html={candidateHtml}
        width={width}
        height={height}
        title={title}
        interactive={interactive}
      />
    );
  }
  if (mode === 'render' && renderSrc) {
    return (
      <div className="dw-fid-scaled-host" style={{ aspectRatio: `${width} / ${height}` }}>
        <img
          src={renderSrc}
          alt={title}
          className="dw-fid-render-img"
          draggable={false}
        />
      </div>
    );
  }
  if (prototypeSrc) {
    return (
      <ScaledFrameContainer width={width} height={height}>
        {scale => (
          <iframe
            title={title}
            src={prototypeSrc}
            sandbox="allow-scripts allow-same-origin"
            className="dw-fid-scaled-iframe"
            style={{
              width: `${width}px`,
              height: `${height}px`,
              transform: `scale(${scale})`,
              pointerEvents: interactive ? 'auto' : 'none',
            }}
          />
        )}
      </ScaledFrameContainer>
    );
  }
  return (
    <div className="dw-fid-empty-layer" style={{ aspectRatio: `${width} / ${height}` }}>
      <span>当前版本尚无可视化原型图</span>
    </div>
  );
}

export function DesignSourceFidelityPanel({
  entry,
  version,
  requirement,
  initialSourceHtml,
  candidateHtml,
  candidateRenderSrc,
}: {
  entry: DesignEntry;
  version: DesignVersion;
  requirement?: DesignRequirement;
  initialSourceHtml?: string;
  candidateHtml?: string;
  candidateRenderSrc?: string;
}) {
  const { theme } = useTheme();
  const anchor: DesignSourceAnchor | undefined = version.sourceAnchor ?? requirement?.sourceAnchor;
  const report: DesignFidelityReport | undefined = version.fidelityReport;
  const boardId = anchor?.boardId ?? report?.anchor.boardId;

  if (!anchor && !report) return null;

  const screenReports = report?.screenReports ?? [];
  const [activeScreenIdx, setActiveScreenIdx] = useState(0);
  const activeScreenReport = screenReports.length > 0 ? screenReports[Math.min(activeScreenIdx, screenReports.length - 1)] : undefined;
  const activeFrameCode = activeScreenReport?.frameCode || anchor?.frameCode || report?.anchor.frameCode || '';
  const activeFrameTitle = activeScreenReport?.frameTitle || anchor?.frameTitle || report?.anchor.frameTitle || activeFrameCode;
  const activeScreenId = activeScreenReport?.screenId;
  const handoffRev = anchor?.handoffRevision ?? report?.anchor.handoffRevision ?? 0;
  const sheetId = anchor?.sheetId ?? report?.anchor.sheetId;
  const matchedDesignScreen = activeScreenId ? version.screens.find(s => s.id === activeScreenId) : version.screens[0];
  const defaultViewport = matchedDesignScreen?.viewport === 'phone'
    ? { width: 375, height: 812 }
    : {
        width: anchor?.fingerprint?.viewport?.width ?? 1280,
        height: anchor?.fingerprint?.viewport?.height ?? 800,
      };
  const [loadedViewport, setLoadedViewport] = useState<{ width: number; height: number } | undefined>(undefined);
  const viewportWidth = loadedViewport?.width ?? defaultViewport.width;
  const viewportHeight = loadedViewport?.height ?? defaultViewport.height;

  const [compareMode, setCompareMode] = useState<CompareMode>('swipe');
  const [split, setSplit] = useState(50);
  const [opacity, setOpacity] = useState(55);
  const [sourceHtml, setSourceHtml] = useState<string | undefined>(initialSourceHtml);
  const [sourceState, setSourceState] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    initialSourceHtml ? 'ready' : 'idle',
  );
  const [sourceError, setSourceError] = useState('');
  const [dragging, setDragging] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const primaryRenderSrc = useMemo(() => {
    if (candidateRenderSrc) return candidateRenderSrc;
    const preferredTheme = theme === 'dark' ? 'dark' : 'light';
    const fallbackTheme = preferredTheme === 'dark' ? 'light' : 'dark';
    if (activeScreenId) {
      const hit = version.renders?.[activeScreenId]?.[preferredTheme] ?? version.renders?.[activeScreenId]?.[fallbackTheme];
      return hit?.id ? designArtifact(entry.projectId, hit.id) : undefined;
    }
    for (const screen of version.screens) {
      const hit = version.renders?.[screen.id]?.[preferredTheme] ?? version.renders?.[screen.id]?.[fallbackTheme];
      if (hit?.id) return designArtifact(entry.projectId, hit.id);
    }
    return undefined;
  }, [activeScreenId, candidateRenderSrc, entry.projectId, theme, version.renders, version.screens]);

  const prototypeSrc = useMemo(() => {
    if (!version.prototypeId) return undefined;
    const base = designArtifact(entry.projectId, version.prototypeId);
    const matchedScreen = activeScreenId ? version.screens.find(s => s.id === activeScreenId) : undefined;
    const rawRoute = matchedScreen?.route?.trim() ?? '';
    const hash = rawRoute ? (rawRoute.startsWith('#') ? rawRoute : `#${rawRoute}`) : '';
    return `${base}?theme=${theme === 'dark' ? 'dark' : 'light'}${hash}`;
  }, [activeScreenId, entry.projectId, theme, version.prototypeId, version.screens]);

  const [candidateView, setCandidateView] = useState<'render' | 'prototype'>(
    primaryRenderSrc ? 'render' : 'prototype',
  );

  useEffect(() => {
    setLoadedViewport(undefined);
    if (initialSourceHtml !== undefined) {
      setSourceHtml(initialSourceHtml);
      setSourceState('ready');
      return;
    }
    if (!boardId) return;
    let cancelled = false;
    setSourceState('loading');
    setSourceError('');

    const loadFrozenSource = async () => {
      try {
        const anchorCode = (anchor?.frameCode ?? report?.anchor.frameCode ?? '').trim().toLowerCase();
        const currentCode = activeFrameCode.trim().toLowerCase();
        const useHandoff = handoffRev > 0 && (!activeScreenReport || !currentCode || currentCode === anchorCode);
        if (useHandoff) {
          try {
            const res = await apiRequest<{ content?: string }>(
              `${designPath(entry.projectId)}/boards/${encodeURIComponent(boardId)}/export?handoff=${handoffRev}`,
            );
            if (res?.content) {
              const parsed = JSON.parse(res.content) as { frame?: { code?: string; html?: string; width?: number; height?: number } };
              const snapCode = (parsed?.frame?.code ?? '').trim().toLowerCase();
              const matchesFrame = !currentCode || !snapCode || snapCode === currentCode;
              if (parsed?.frame?.html && matchesFrame && !cancelled) {
                setSourceHtml(parsed.frame.html);
                if (parsed.frame.width && parsed.frame.height) {
                  setLoadedViewport({ width: parsed.frame.width, height: parsed.frame.height });
                }
                setSourceState('ready');
                return;
              }
            }
          } catch {
            // Handoff 快照读取失败时自动回退读取草稿当前画框
          }
        }
        const boardRes = await apiRequest<{ board?: DesignBoardEntry }>(
          `${designPath(entry.projectId)}/boards/${encodeURIComponent(boardId)}${sheetId ? `?sheet=${encodeURIComponent(sheetId)}` : ''}`,
        );
        const board = boardRes?.board;
        if (board && !cancelled) {
          const sel = activeFrameCode.trim().toLowerCase();
          const hit =
            (sel ? board.frames.find(f => f.code.toLowerCase() === sel || f.id.toLowerCase() === sel) : undefined) ??
            board.frames.find(f => f.id === board.winnerFrameId) ??
            board.frames[0];
          if (hit) {
            setSourceHtml(resolveBoardFrameSrcDoc(hit));
            if (hit.width && hit.height) {
              setLoadedViewport({ width: hit.width, height: hit.height });
            }
            setSourceState('ready');
            return;
          }
        }
        if (!cancelled) {
          setSourceState('error');
          setSourceError('未能读取源草稿 HTML 快照，可点击右上角直达原草稿核对。');
        }
      } catch {
        if (!cancelled) {
          setSourceState('error');
          setSourceError('源草稿快照加载失败，可点击右上角直达原草稿核对。');
        }
      }
    };
    void loadFrozenSource();
    return () => {
      cancelled = true;
    };
  }, [activeFrameCode, activeScreenReport, anchor?.frameCode, boardId, entry.projectId, handoffRev, initialSourceHtml, report?.anchor.frameCode, sheetId]);

  const updateSplitFromPointer = (clientX: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(100, Math.round(((clientX - rect.left) / rect.width) * 100)));
    setSplit(pct);
  };

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (compareMode !== 'swipe') return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    updateSplitFromPointer(event.clientX);
  };

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging || compareMode !== 'swipe') return;
    updateSplitFromPointer(event.clientX);
  };

  const handleStagePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
  };

  const boardHref = boardId
    ? `/design?${new URLSearchParams({
        project: entry.projectId,
        board: boardId,
        ...(sheetId ? { sheet: sheetId } : {}),
      })}`
    : undefined;

  const unexplainedDrifts: readonly DesignFidelityDrift[] = activeScreenReport
    ? activeScreenReport.unexplainedDrifts
    : (report?.unexplainedDrifts ?? []);
  const declaredDeviations: readonly DesignFidelityDeviation[] = report?.declaredDeviations ?? [];
  const blockingCount = (report?.unexplainedDrifts ?? []).filter(d => d.severity === 'error').length +
    screenReports.filter(s => s.status !== 'passed').length;
  const verdictState: 'passed' | 'failed' | 'anchor' = report
    ? report.status === 'passed' && blockingCount === 0
      ? 'passed'
      : 'failed'
    : 'anchor';

  const displayedScores = activeScreenReport?.scores ?? report?.scores;
  const displayedOverall = activeScreenReport?.overallScore ?? report?.overallScore;
  const paletteBorderAvg = displayedScores
    ? Math.round((displayedScores.palette + displayedScores.borders) / 2)
    : undefined;

  const verdictText = report
    ? verdictState === 'passed'
      ? `与源草稿 ${boardId}${activeFrameCode ? `（${activeFrameCode}${handoffRev ? ` · R${handoffRev}` : ''}）` : ''} 综合保真度 ${report.overallScore}%${screenReports.length > 1 ? `（共 ${screenReports.length} 屏逐屏通过）` : ''}，${declaredDeviations.length ? `含 ${declaredDeviations.length} 处已说明调整，` : ''}零未声明高危偏离。`
      : `与源草稿 ${boardId} 保真度 ${report.overallScore}%（阈值 ${report.minScore}%），存在 ${unexplainedDrifts.length} 处未声明偏离，请拉动卷帘核验。`
    : `已冻结源草稿 ${boardId}${activeFrameCode ? `（${activeFrameCode}${handoffRev ? ` · R${handoffRev}` : ''}）` : ''} 锚点指纹，可直接拖动卷帘核验正式稿还原度。`;

  return (
    <section
      className="dw-fid-panel"
      data-fidelity-state={verdictState}
      aria-label="与源草稿对账"
    >
      <header className="dw-fid-head">
        <div className="dw-fid-title-row">
          <span className="dw-fid-badge" data-state={verdictState}>
            {verdictState === 'passed' ? (
              <ShieldCheck size={14} aria-hidden />
            ) : verdictState === 'failed' ? (
              <AlertTriangle size={14} aria-hidden />
            ) : (
              <CheckCircle2 size={14} aria-hidden />
            )}
            {verdictState === 'passed'
              ? 'G-15 保真通过'
              : verdictState === 'failed'
                ? '存在未声明偏离'
                : '源锚点已冻结'}
          </span>
          <h3>与源草稿对账</h3>
          {boardId && (
            <span className="dw-fid-meta">
              {boardId}
              {activeFrameCode ? ` · ${activeFrameCode}` : ''}
              {handoffRev > 0 ? ` · 冻结快照 R${handoffRev}` : ''}
              {report?.renderMode === 'playwright' ? ' · Chromium 实景核验' : ''}
              {anchor?.htmlSha256 ? ` · #${anchor.htmlSha256.slice(0, 8)}` : ''}
            </span>
          )}
        </div>
        {boardHref && (
          <Link className="dw-fid-source-link" to={boardHref}>
            打开源草稿 <ExternalLink size={13} aria-hidden />
          </Link>
        )}
      </header>

      <p className="dw-fid-verdict">{verdictText}</p>

      {screenReports.length > 1 && (
        <div className="dw-fid-screens" role="tablist" aria-label="逐屏对账切换">
          {screenReports.map((sr, idx) => (
            <button
              key={`${sr.screenId}-${sr.frameCode}`}
              type="button"
              role="tab"
              aria-selected={idx === activeScreenIdx}
              data-state={sr.status}
              onClick={() => setActiveScreenIdx(idx)}
            >
              <span>{sr.screenName || sr.frameTitle || sr.frameCode}</span>
              <small>{sr.overallScore}%</small>
            </button>
          ))}
        </div>
      )}

      {report && displayedScores ? (
        <div className="dw-fid-metrics" role="list" aria-label="保真度四维指标">
          <div className="dw-fid-metric" role="listitem" data-tone={(displayedOverall ?? 0) >= report.minScore ? 'ok' : 'danger'}>
            <span>{activeScreenReport ? '当前屏保真度' : '综合保真度'}</span>
            <strong>{displayedOverall}%</strong>
            <small>门槛 {report.minScore}%</small>
          </div>
          <div className="dw-fid-metric" role="listitem" data-tone={displayedScores.structure >= 80 ? 'ok' : 'warn'}>
            <span>结构与导航</span>
            <strong>{displayedScores.structure}%</strong>
            <small>{anchor ? `${anchor.fingerprint.columnEstimate} 列 · ${anchor.fingerprint.sectionCount} 区块` : '骨架、导航与分栏'}</small>
          </div>
          <div className="dw-fid-metric" role="listitem" data-tone={displayedScores.copy >= 80 ? 'ok' : 'warn'}>
            <span>标题与按钮</span>
            <strong>{displayedScores.copy}%</strong>
            <small>{anchor ? `${anchor.fingerprint.headingTexts.length} 标题 · ${anchor.fingerprint.ctaTexts.length} CTA` : '核心文案'}</small>
          </div>
          <div
            className="dw-fid-metric"
            role="listitem"
            data-tone={(paletteBorderAvg ?? 100) >= 80 ? 'ok' : 'warn'}
          >
            <span>配色与无横线</span>
            <strong>{paletteBorderAvg}%</strong>
            <small>配色 {displayedScores.palette}% · 无横线 {displayedScores.borders}%</small>
          </div>
          {typeof displayedScores.visual === 'number' && (
            <div className="dw-fid-metric" role="listitem" data-tone={displayedScores.visual >= 80 ? 'ok' : 'warn'}>
              <span>视觉像素</span>
              <strong>{displayedScores.visual}%</strong>
              <small>同视口实拍比对</small>
            </div>
          )}
        </div>
      ) : anchor ? (
        <div className="dw-fid-metrics" role="list" aria-label="冻结源锚点特征">
          <div className="dw-fid-metric" role="listitem">
            <span>源视口</span>
            <strong>{anchor.fingerprint.viewport.width}×{anchor.fingerprint.viewport.height}</strong>
            <small>{anchor.fingerprint.theme === 'dark' ? '深色主题' : '浅色主题'}</small>
          </div>
          <div className="dw-fid-metric" role="listitem">
            <span>骨架结构</span>
            <strong>{anchor.fingerprint.columnEstimate} 列</strong>
            <small>{anchor.fingerprint.sectionCount} 个区块</small>
          </div>
          <div className="dw-fid-metric" role="listitem">
            <span>关键文案</span>
            <strong>{anchor.fingerprint.headingTexts.length} 标题</strong>
            <small>{anchor.fingerprint.ctaTexts.length} 个操作按钮</small>
          </div>
          <div className="dw-fid-metric" role="listitem">
            <span>边界线条</span>
            <strong>{anchor.fingerprint.borderLineCount} 条</strong>
            <small>主色 {anchor.fingerprint.palette.accent}</small>
          </div>
        </div>
      ) : null}

      <div className="dw-fid-toolbar">
        <div className="dw-segments" role="group" aria-label="源草稿对比方式">
          <button
            type="button"
            aria-pressed={compareMode === 'swipe'}
            onClick={() => setCompareMode('swipe')}
          >
            <SlidersHorizontal size={13} aria-hidden /> 卷帘拉杆
          </button>
          <button
            type="button"
            aria-pressed={compareMode === 'overlay'}
            onClick={() => setCompareMode('overlay')}
          >
            <Layers size={13} aria-hidden /> 半透明叠影
          </button>
          <button
            type="button"
            aria-pressed={compareMode === 'pair'}
            onClick={() => setCompareMode('pair')}
          >
            <Columns2 size={13} aria-hidden /> 并排对照
          </button>
        </div>

        <div className="dw-fid-toolbar-right">
          {compareMode === 'swipe' && (
            <label className="dw-fid-slider-label">
              <span>卷帘位置 {split}%</span>
              <input
                type="range"
                min={0}
                max={100}
                value={split}
                aria-label="源草稿与正式稿卷帘对比位置"
                onChange={event => setSplit(Number(event.target.value))}
              />
            </label>
          )}
          {compareMode === 'overlay' && (
            <label className="dw-fid-slider-label">
              <span>正式稿叠影 {opacity}%</span>
              <input
                type="range"
                min={0}
                max={100}
                value={opacity}
                aria-label="正式稿叠影透明度"
                onChange={event => setOpacity(Number(event.target.value))}
              />
            </label>
          )}
          {primaryRenderSrc && prototypeSrc && !candidateHtml && (
            <div className="dw-segments" role="group" aria-label="正式稿预览来源">
              <button
                type="button"
                aria-pressed={candidateView === 'render'}
                onClick={() => setCandidateView('render')}
              >
                渲染图
              </button>
              <button
                type="button"
                aria-pressed={candidateView === 'prototype'}
                onClick={() => setCandidateView('prototype')}
              >
                实时原型
              </button>
            </div>
          )}
        </div>
      </div>

      {sourceState === 'loading' ? (
        <ContentLoading className="dw-fid-loading" variant="panel" label={`正在读取源草稿 ${boardId} 的冻结画面`} />
      ) : sourceState === 'error' ? (
        <p className="dw-fid-error" role="status">{sourceError}</p>
      ) : compareMode === 'pair' ? (
        <div className="dw-fid-pair">
          <figure className="dw-fid-figure">
            <figcaption>源草稿 · {boardId} {activeFrameTitle ? `（${activeFrameTitle}）` : ''}</figcaption>
            {sourceHtml ? (
              <ScaledDraftFrame
                html={sourceHtml}
                width={viewportWidth}
                height={viewportHeight}
                title={`源草稿 ${boardId} ${activeFrameCode}`}
              />
            ) : (
              <div className="dw-fid-empty-layer">暂无源草稿画面</div>
            )}
          </figure>
          <figure className="dw-fid-figure">
            <figcaption>正式稿 · {entry.id} V{version.version}</figcaption>
            <CandidateSurface
              mode={candidateView}
              renderSrc={primaryRenderSrc}
              prototypeSrc={prototypeSrc}
              candidateHtml={candidateHtml}
              width={viewportWidth}
              height={viewportHeight}
              title={`正式稿 ${entry.id} V${version.version}`}
            />
          </figure>
        </div>
      ) : (
        <div
          ref={stageRef}
          className={`dw-fid-stage${compareMode === 'swipe' ? ' dw-fid-stage--swipe' : ''}${dragging ? ' is-dragging' : ''}`}
          style={{ aspectRatio: `${viewportWidth} / ${viewportHeight}` }}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onPointerCancel={handleStagePointerUp}
        >
          <div className="dw-fid-layer dw-fid-layer--base">
            {sourceHtml ? (
              <ScaledDraftFrame
                html={sourceHtml}
                width={viewportWidth}
                height={viewportHeight}
                title={`源草稿 ${boardId} ${activeFrameCode}`}
              />
            ) : (
              <div className="dw-fid-empty-layer">暂无源草稿画面</div>
            )}
          </div>

          <div
            className="dw-fid-layer dw-fid-layer--top"
            style={
              compareMode === 'swipe'
                ? { clipPath: `inset(0 0 0 ${split}%)` }
                : { opacity: opacity / 100 }
            }
          >
            <CandidateSurface
              mode={candidateView}
              renderSrc={primaryRenderSrc}
              prototypeSrc={prototypeSrc}
              candidateHtml={candidateHtml}
              width={viewportWidth}
              height={viewportHeight}
              title={`正式稿 ${entry.id} V${version.version}`}
            />
          </div>

          <span className="dw-fid-corner dw-fid-corner--left">源草稿 · {boardId}</span>
          <span className="dw-fid-corner dw-fid-corner--right">正式稿 · V{version.version}</span>

          {compareMode === 'swipe' && (
            <div className="dw-fid-divider" style={{ left: `${split}%` }} aria-hidden>
              <span className="dw-fid-handle" />
            </div>
          )}
        </div>
      )}

      {unexplainedDrifts.length > 0 && (
        <div className="dw-fid-section">
          <h4>未声明的偏离（{unexplainedDrifts.length}）</h4>
          <ul className="dw-fid-list dw-fid-list--drifts">
            {unexplainedDrifts.map(drift => (
              <li key={drift.id} data-severity={drift.severity}>
                <span className="dw-fid-dim">{DIMENSION_LABELS[drift.dimension] ?? drift.dimension}</span>
                <div className="dw-fid-item-body">
                  <strong>{drift.summary}</strong>
                  <small>源草稿预期：{drift.expected} · 候选实际：{drift.actual}</small>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {declaredDeviations.length > 0 && (
        <div className="dw-fid-section">
          <h4>已白纸黑字声明的调整（{declaredDeviations.length}）</h4>
          <ul className="dw-fid-list dw-fid-list--deviations">
            {declaredDeviations.map((dev, idx) => (
              <li key={`${dev.dimension}-${dev.driftId ?? idx}`}>
                <span className="dw-fid-dim">{DIMENSION_LABELS[dev.dimension] ?? dev.dimension}</span>
                <div className="dw-fid-item-body">
                  <strong>改了什么：{dev.what}</strong>
                  <small>原因：{dev.why}</small>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
