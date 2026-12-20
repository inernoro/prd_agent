import { Folder, Grid2X2, Layers, Link2, List, Lock, Maximize, MessageSquare, Search, Users, X } from 'lucide-react';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { cardSnapshot } from '@/components/layout/CardVisit';
import { SurfaceCard } from '@/components/layout/SurfaceCard';
import { useEffect, useState, type ReactNode } from 'react';
import { cdsHoleImage } from '../../../../src/shared/cds-hole';
import type { DesignComment, DesignEntry, DesignModuleRef, DesignTheme, DesignVersion, DesignViewerState, DesignWorkspace } from '../../../../src/shared/design-workspace';
import { charterOf, FrameworkBadge, FrameworkPreview, FrameworkStatus, frameworkTabs, frameworkUses } from './DesignFrameworkCards';
import { DesignFrameworkHub } from './DesignPanels';
import { DesignRequirementList } from './DesignRequirements';
import { designWayLibraryPath } from './DesignQuestionView';
import { controlShort } from './DesignControl';
import { adoptedFrameworkVersion } from '../../../../src/shared/design-workspace';
import { designArtifact, designDate, designPublisherLabel, designStatus, failedBaseline, isNewDesignRequirement, latestDesign, legacyRequirementGroup, newDesignLabel, openReviews, scopeKey, statusNames, type DesignCommand } from './design-ui';
import {
  effectiveBoardVisibility,
  isAgentAuthoredBoard,
  isBoardOwnedByActor,
  sourceBoardIdOfVersion,
  type DesignBoardEntry,
} from '../../../../src/shared/design-board';

export const libraryStatuses = [
  ['all', '全部状态'], ['attention', '等你处理'], ['unassigned', '待认领需求'],
  ['review', statusNames.review], ['failed', statusNames.failed],
  ['draft', statusNames.draft], ['passed', statusNames.passed],
] as const;
const legacyStatuses: Record<string, string> = { active: '原筛选 · 实现中', signed: '原筛选 · 已验收', frozen: '原筛选 · 已定稿' };
export const libraryStatus = (value: string | null) =>
  value && (libraryStatuses.some(([id]) => id === value) || Object.hasOwn(legacyStatuses, value)) ? value : '';

export type LibraryKindFilter = 'all' | 'design' | 'board';

type LibraryQuery = {
  search: string; group: string; status: string; tag: string; framework: string; system: string; module: string;
};
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const isPrototypeBuild = () =>
  Boolean(typeof document !== 'undefined' && document?.querySelector?.('meta[name="cds-prototype-build"]'));

const pageTheme = (): DesignTheme =>
  typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark' ? 'dark' : 'light';
function usePageTheme(): DesignTheme {
  const [theme, setTheme] = useState(pageTheme);
  useEffect(() => {
    const follow = () => setTheme(pageTheme());
    follow();
    const observer = new MutationObserver(follow);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

function DesignMicroCoverSvg({ entry, version, theme }: { entry?: DesignEntry; version: DesignVersion; theme: DesignTheme }) {
  const key = `${entry?.designKey ?? ''} ${version.framework ?? ''} ${entry?.scope?.moduleId ?? ''}`.toLowerCase();
  const isSplit = key.includes('record') || key.includes('visual');
  const isMobile = key.includes('mobile') || key.includes('field');
  const dark = theme === 'dark';

  const pageBg = dark ? '#191b20' : '#ffffff';
  const pageHead = dark ? '#21242c' : '#f8f6f2';
  const pageBorder = dark ? '#2f333d' : '#e4e0d8';
  const inkStrong = dark ? '#d4d4d8' : '#44403c';
  const inkMuted = dark ? '#52525b' : '#d6d3cd';
  const inkSoft = dark ? '#2c303a' : '#ece9e2';
  const statusBar = dark ? '#4ade80' : '#5b9a6f';
  const cta = '#e05d26';

  return (
    <svg className="db-doc-svg-thumb" viewBox="0 0 240 142" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <rect x="0.5" y="0.5" width="239" height="141" rx="4.5" fill={pageBg} stroke={pageBorder} strokeWidth="1" />
      <rect x="1" y="1" width="238" height="22" rx="4" fill={pageHead} />
      <line x1="1" y1="23" x2="239" y2="23" stroke={pageBorder} strokeWidth="1" />
      <rect x="12" y="9" width="34" height="5" rx="2" fill={inkStrong} opacity="0.72" />
      <rect x="52" y="10" width="24" height="3.5" rx="1.5" fill={inkMuted} />
      <rect x="182" y="8" width="18" height="7" rx="2" fill={inkSoft} />
      <rect x="204" y="8" width="24" height="7" rx="2" fill={cta} opacity="0.9" />

      {isMobile ? (
        <>
          <rect x="76" y="30" width="88" height="102" rx="7" fill={pageHead} stroke={pageBorder} strokeWidth="1" />
          <rect x="85" y="39" width="42" height="5" rx="2" fill={inkStrong} opacity="0.72" />
          <rect x="85" y="50" width="70" height="24" rx="4" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
          <rect x="85" y="80" width="70" height="20" rx="4" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
          <rect x="85" y="108" width="70" height="14" rx="3.5" fill={inkStrong} opacity="0.82" />
        </>
      ) : isSplit ? (
        <>
          <rect x="12" y="32" width="144" height="98" rx="4" fill={pageBg} stroke={pageBorder} strokeWidth="0.9" />
          <rect x="20" y="42" width="54" height="5" rx="2" fill={inkStrong} opacity="0.7" />
          <rect x="20" y="55" width="126" height="12" rx="2.5" fill={inkSoft} />
          <rect x="20" y="72" width="126" height="12" rx="2.5" fill={inkSoft} />
          <rect x="20" y="89" width="126" height="12" rx="2.5" fill={inkSoft} />
          <rect x="20" y="108" width="78" height="10" rx="2.5" fill={inkMuted} opacity="0.55" />

          <rect x="164" y="32" width="64" height="98" rx="4" fill={pageHead} stroke={pageBorder} strokeWidth="0.9" />
          <rect x="172" y="42" width="34" height="4.5" rx="2" fill={inkStrong} opacity="0.65" />
          <rect x="172" y="54" width="48" height="18" rx="3" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
          <rect x="172" y="78" width="48" height="18" rx="3" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
        </>
      ) : (
        <>
          <rect x="14" y="33" width="48" height="5.5" rx="2" fill={inkStrong} opacity="0.76" />
          <line x1="14" y1="47" x2="226" y2="47" stroke={pageBorder} strokeWidth="0.9" />
          {[58, 74, 90, 106].map((y, i) => (
            <g key={y}>
              <rect x="14" y={y} width={i % 2 === 0 ? 44 : 38} height="4.5" rx="2" fill={inkStrong} opacity="0.66" />
              <rect x="86" y={y} width="26" height="4.5" rx="2" fill={inkMuted} opacity="0.7" />
              <rect x="150" y={y} width="18" height="4.5" rx="2" fill={statusBar} opacity="0.78" />
              <rect x="198" y={y} width="24" height="4.5" rx="2" fill={inkMuted} opacity="0.5" />
            </g>
          ))}
        </>
      )}
      <text x="228" y="135" textAnchor="end" fill={inkMuted} fontSize="7.5" fontFamily="JetBrains Mono, monospace">
        V{version.version}
      </text>
    </svg>
  );
}

function DesignCover({ projectId, entry, version, theme, pending, richFallback }: {
  projectId: string; entry?: DesignEntry; version: DesignVersion; theme: DesignTheme; pending?: boolean; richFallback?: boolean;
}) {
  const screen = version.screens.find(scene => version.renders?.[scene.id]?.[theme])
    ?? version.screens.find(scene => version.renders?.[scene.id]);
  const selectedTheme = screen?.themes.includes(theme) ? theme : screen?.themes[0] ?? theme;
  const shot = screen && version.renders?.[screen.id];
  const render = [version.cover, version.coverDark].find(cover => cover?.theme === theme) ?? shot?.[theme]
    ?? version.cover ?? shot?.[selectedTheme];
  if (render) return <img src={designArtifact(projectId, render.id)} alt="" loading="lazy" />;
  if (richFallback) return <DesignMicroCoverSvg entry={entry} version={version} theme={theme} />;
  return <span className="dw-mini-empty" aria-hidden>{pending ? '封面生成中' : <Layers size={16} />}</span>;
}

export function BoardCanvasGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="1.5" y="3.25" width="7.25" height="9.5" rx="1.6" />
      <rect x="10.5" y="2.25" width="4" height="6.75" rx="1.25" />
      <path d="M8.75 6.5h1.75" />
      <circle cx="12.5" cy="12" r="1.35" />
    </svg>
  );
}

function resolveBoardBrandKind(board: DesignBoardEntry): 'cds' | 'map' | 'llmgw' {
  const sys = (board.scope?.systemId ?? '').trim().toLowerCase();
  if (sys === 'llmgw' || sys === 'llm-gateway') return 'llmgw';
  if (sys === 'map' || sys === 'prd-admin' || sys === 'prd-api' || sys === 'prd-agent') return 'map';
  if (sys === 'cds') return 'cds';

  if (board.frames.some(f => f.template?.startsWith('gw-'))) return 'llmgw';
  if (board.frames.some(f => f.template?.startsWith('mob-'))) return 'map';
  if (board.frames.some(f => f.template?.startsWith('cds-'))) return 'cds';

  const hay = `${board.group ?? ''} ${board.title}`.toLowerCase();
  if (hay.includes('fw-llmgw') || /\bllmgw\b|llm\s*gateway|模型网关/.test(hay)) return 'llmgw';
  if (hay.includes('fw-map-admin') || /\bprd-admin\b|(?:^|[\s·\-_/])map(?:$|[\s·\-_/]|平台|管理台|移动端)/.test(hay)) return 'map';
  if (hay.includes('fw-cds-ui')) return 'cds';
  return 'cds';
}

function isDarkFrame(frame: DesignBoardEntry['frames'][number]): boolean {
  if (frame.template && (frame.template.startsWith('mob-') || frame.template.startsWith('gw-') || frame.template.startsWith('cds-'))) {
    return frame.code.toLowerCase() !== '1d';
  }
  const head = (frame.html ?? '').slice(0, 600);
  if (/<html[^>]*data-theme=['"]dark['"]/i.test(head)) return true;
  if (/dark/i.test(frame.file) || /深色|黑天|夜间/.test(frame.title)) return true;
  return false;
}

function BoardMiniThumbnail({ board, theme }: { board: DesignBoardEntry; theme: DesignTheme }) {
  const frames = board.frames;
  const count = frames.length;
  const patternId = `dots-${board.id.replace(/[^a-zA-Z0-9_-]/g, '')}-${theme}`;
  const dark = theme === 'dark';
  const brandKind = resolveBoardBrandKind(board);
  const hasNotes = Boolean(board.notes?.length);

  const cardBg = dark ? '#1f2229' : '#ffffff';
  const cardAlt = dark ? '#262932' : '#f8f6f2';
  const darkFrameBg = '#14161c';
  const darkFrameBlock = '#252833';
  const border = dark ? '#383c48' : '#d8d3c9';
  const borderFocus = dark ? '#d4d4d8' : '#44403c';
  const ink = dark ? '#e4e4e7' : '#292524';
  const sub = dark ? '#9ca3af' : '#78716c';
  const block = dark ? '#2c303b' : '#ece8e1';
  const warmHint = brandKind === 'cds'
    ? (dark ? 'rgba(242, 109, 13, 0.38)' : 'rgba(242, 109, 13, 0.24)')
    : brandKind === 'llmgw'
      ? (dark ? 'rgba(139, 92, 246, 0.36)' : 'rgba(124, 58, 237, 0.2)')
      : (dark ? 'rgba(217, 119, 87, 0.36)' : 'rgba(194, 65, 12, 0.2)');

  const hasWideDesktop = frames.some(f => f.width >= 720);
  const previewFrames = frames.slice(0, hasWideDesktop ? 3 : 4);
  const extraCount = Math.max(0, count - previewFrames.length);

  return (
    <svg
      className="db-board-svg-thumb"
      viewBox="0 0 260 150"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <pattern id={patternId} width="14" height="14" patternUnits="userSpaceOnUse">
          <circle cx="3" cy="3" r="0.95" fill="var(--db-canvas-dot)" />
        </pattern>
      </defs>
      <rect width="260" height="150" fill="var(--db-canvas-bg)" />
      <rect width="260" height="150" fill={`url(#${patternId})`} />

      {/* 左上角真实企业品牌标识与画板题头锚点 */}
      <g transform="translate(12, 11)">
        {brandKind === 'cds' ? (
          <image x="0" y="0" width="14" height="14" href={cdsHoleImage} />
        ) : brandKind === 'map' ? (
          <g transform="scale(0.44)" fill="#d97757">
            <path d="m10 12.6 6 6.2v6.6l-6-6.2ZM22 12.6l-6 6.2v6.6l6-6.2Z" opacity="0.5" />
            <path d="M5 7.4 10 12.8v12.8H5ZM27 7.4 22 12.8v12.8h5Z" stroke="#d97757" strokeWidth="1.8" strokeLinejoin="round" />
          </g>
        ) : (
          <g>
            <rect x="0" y="0" width="14" height="14" rx="3.5" fill="#7c3aed" />
            <path d="M2.5 7h1.6l1.3 3.6 2.3-7.2 1.5 3.6h2.3" fill="none" stroke="#ffffff" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        )}
        <rect x="19" y="3" width="68" height="4.5" rx="2" fill={ink} fillOpacity="0.62" />
        <rect x="19" y="10" width="44" height="3" rx="1.5" fill={sub} fillOpacity="0.42" />
        {extraCount > 0 && (
          <g transform="translate(208, 0)">
            <rect width="28" height="14" rx="7" fill={cardBg} stroke={border} strokeWidth="0.9" />
            <text x="14" y="10" textAnchor="middle" fill={sub} fontSize="7.5" fontWeight="600" fontFamily="JetBrains Mono, monospace">
              +{extraCount}
            </text>
          </g>
        )}
      </g>

      {previewFrames.length === 0 ? (
        <g transform="translate(74, 48)">
          <rect width="112" height="68" rx="8" fill={cardAlt} stroke={border} strokeWidth="1" strokeDasharray="3 2" />
          <text x="56" y="38" textAnchor="middle" fill={sub} fontSize="8.5" fontFamily="Inter, system-ui, sans-serif">空白自由画板</text>
        </g>
      ) : hasWideDesktop ? (
        (() => {
          const cols = previewFrames.length;
          const gap = cols === 1 ? 0 : 8;
          const totalPad = 24;
          const cardW = Math.floor((260 - totalPad - gap * (cols - 1)) / cols);
          const noteH = hasNotes ? 14 : 0;
          const frameY = hasNotes ? 50 : 38;
          const frameH = hasNotes ? 86 : 96;
          return previewFrames.map((f, idx) => {
            const x = 12 + idx * (cardW + gap);
            const isMobileFrame = f.width <= 440;
            const actualW = isMobileFrame ? Math.min(cardW, 44) : cardW;
            const fDark = isDarkFrame(f);
            const surface = fDark ? darkFrameBg : cardBg;
            const innerBlock = fDark ? darkFrameBlock : block;
            const labelFill = fDark ? '#f4f4f5' : ink;
            const isSelected = board.winnerFrameId ? board.winnerFrameId === f.id : idx === 0;
            return (
              <g key={f.id} transform={`translate(${x}, 32)`}>
                {idx > 0 && (
                  <line x1={-gap + 1} y1={frameY - 32 + frameH * 0.45} x2="-1" y2={frameY - 32 + frameH * 0.45} stroke={sub} strokeWidth="0.9" strokeDasharray="2 1.5" />
                )}
                {hasNotes && (
                  <g>
                    <rect width={actualW} height={noteH} rx="3.5" fill={cardAlt} stroke={border} strokeWidth="0.75" />
                    <rect x="5" y="4" width={Math.max(12, actualW * 0.48)} height="2.6" rx="1.2" fill={ink} fillOpacity="0.45" />
                    <rect x="5" y="9" width={Math.max(10, actualW * 0.72)} height="2.2" rx="1" fill={sub} fillOpacity="0.38" />
                  </g>
                )}
                <g transform={`translate(0, ${frameY - 32})`}>
                  <rect width={actualW} height={frameH} rx="6" fill={surface} stroke={isSelected ? borderFocus : border} strokeWidth={isSelected ? '1.3' : '0.95'} />
                  {/* 真实顶栏 + 左轨 + 业务卡片骨架 */}
                  <rect x="1" y="1" width={actualW - 2} height="12" rx="5" fill={fDark ? '#1c1f28' : cardAlt} />
                  <circle cx="7" cy="7" r="2.3" fill={brandKind === 'cds' ? '#f26d0d' : brandKind === 'llmgw' ? '#7c3aed' : '#d97757'} />
                  <text x="13" y="9.8" fill={labelFill} fontSize="7.2" fontWeight="700" fontFamily="JetBrains Mono, monospace">
                    {f.code.slice(0, 4)}
                  </text>
                  <rect x={Math.max(16, actualW - 18)} y="4.5" width="13" height="5" rx="2" fill={warmHint} />
                  {!isMobileFrame && (
                    <rect x="3.5" y="16" width="6" height={frameH - 20} rx="2" fill={innerBlock} fillOpacity="0.75" />
                  )}
                  <g transform={`translate(${isMobileFrame ? 5 : 13}, 17)`}>
                    <rect x="0" y="0" width={Math.max(12, (actualW - (isMobileFrame ? 10 : 18)) * 0.52)} height="4.2" rx="1.6" fill={labelFill} fillOpacity="0.62" />
                    <rect x="0" y="8" width={Math.max(14, (actualW - (isMobileFrame ? 10 : 18)) * 0.46)} height="24" rx="3" fill={innerBlock} />
                    {!isMobileFrame && (
                      <rect
                        x={Math.max(16, (actualW - 18) * 0.51)}
                        y="8"
                        width={Math.max(12, (actualW - 18) * 0.47)}
                        height="24"
                        rx="3"
                        fill={idx === 1 ? warmHint : innerBlock}
                      />
                    )}
                    <rect x="0" y="36" width={Math.max(14, actualW - (isMobileFrame ? 10 : 18))} height="22" rx="3" fill={innerBlock} fillOpacity="0.82" />
                  </g>
                </g>
              </g>
            );
          });
        })()
      ) : (
        previewFrames.map((f, idx) => {
          const cols = Math.max(1, previewFrames.length);
          const gap = 8;
          const cardW = Math.min(54, Math.floor((236 - gap * (cols - 1)) / cols));
          const startX = Math.round((260 - (cardW * cols + gap * (cols - 1))) / 2);
          const x = startX + idx * (cardW + gap);
          const fDark = isDarkFrame(f);
          const surface = fDark ? darkFrameBg : cardBg;
          const innerBlock = fDark ? darkFrameBlock : block;
          const labelFill = fDark ? '#f4f4f5' : ink;
          const isSelected = board.winnerFrameId ? board.winnerFrameId === f.id : idx === 1;
          return (
            <g key={f.id} transform={`translate(${x}, ${idx % 2 === 1 ? 33 : 38})`}>
              <rect width={cardW} height="96" rx="7" fill={surface} stroke={isSelected ? borderFocus : border} strokeWidth={isSelected ? '1.35' : '0.95'} />
              <text x="6" y="12" fill={labelFill} fontSize="7.4" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                {f.code.slice(0, 4)}
              </text>
              <rect x="6" y="18" width={cardW - 12} height="24" rx="4" fill={idx === 1 ? warmHint : innerBlock} />
              <rect x="6" y="47" width={Math.floor((cardW - 16) / 2)} height="18" rx="3" fill={innerBlock} />
              <rect x={10 + Math.floor((cardW - 16) / 2)} y="47" width={Math.floor((cardW - 16) / 2)} height="18" rx="3" fill={innerBlock} />
              <rect x="6" y="70" width={cardW - 12} height="16" rx="3" fill={innerBlock} />
            </g>
          );
        })
      )}
    </svg>
  );
}

type CardProps = {
  entry: DesignEntry; workspace: DesignWorkspace; viewer: DesignViewerState; theme: DesignTheme; href: string;
  onLarge: (entry: DesignEntry, version: DesignVersion) => void;
  task?: CardTask;
  showKindBadge?: boolean;
};
type CardTask = { label: string; href: string } | { label: string; open: () => void };

function DesignCard({ entry, workspace, viewer, theme, href, onLarge, task, showKindBadge }: CardProps) {
  const version = latestDesign(entry);
  const status = designStatus(entry);
  const failed = failedBaseline(entry);
  const action = task ?? (failed === undefined ? undefined : { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
  const target = action && 'href' in action ? action.href : href;
  const unread = newDesignLabel(entry, viewer);
  const held = controlShort(entry.control);
  const framework = workspace.frameworks.find(row => row.id === version.framework);
  const refBoardId = sourceBoardIdOfVersion(version.note, version.tags);
  return <SurfaceCard surfaceId={`design:${entry.id}`} className="dw-design-card" data-state={status} data-testid={`design-card-${entry.id}`}>
    <div className="dw-thumb">
      <DesignCover projectId={workspace.projectId} entry={entry} version={version} theme={theme} pending={workspace.coverPending} richFallback={showKindBadge || isPrototypeBuild()} />
      {action && 'open' in action
        ? <button className="dw-card-cover" type="button" aria-label={'打开稿件 ' + version.title} aria-description={action.label} onClick={action.open} />
        : <Link className="dw-card-cover" to={target}
          aria-label={'打开稿件 ' + version.title} aria-description={action?.label} />}
      {unread && <span className="dw-card-new">{unread}</span>}
      {!entry.readOnlyDemo && <button className="ep-button dw-card-screen" type="button" aria-label={'大屏查看 ' + version.title}
        onClick={() => onLarge(entry, version)}><Maximize />大屏</button>}
    </div>
    <footer>
      <div className="dw-card-heading">
        <Link className="dw-card-title" to={target} title={version.title}>{version.title}</Link>
      </div>
      <div className="dw-card-meta">
        <span className="dw-status" data-state={status}>{entry.readOnlyDemo ? '只读演示' : status === 'failed' && failed !== undefined ? `V${failed} 未通过` : statusNames[status]}</span>
        {held ? <span className="dw-card-ctl" data-state={held.state} data-mine={held.mine || undefined} title={held.title}>{held.text}</span>
          : refBoardId ? (
            <Link
              className="db-ref-inline"
              data-testid={`ref-board-chip-${entry.id}`}
              to={'/design?' + new URLSearchParams({ project: workspace.projectId, board: refBoardId })}
            >
              <Link2 size={11} />引自画板 {refBoardId}
            </Link>
          )
          : <time dateTime={version.createdAt}>{designDate(version.createdAt)}</time>}
      </div>
      <div className="dw-card-provenance">
        <span className="dw-card-person" title={designPublisherLabel(version.publisher.label)}>{designPublisherLabel(version.publisher.label).slice(0, 1)}</span>
        <code>V{version.version}</code>
        {entry.comments.length > 0 && <small className="dw-card-comments"><MessageSquare />{entry.comments.length}</small>}
        <span className="dw-card-framework">{framework
          ? <FrameworkBadge id={framework.id} version={version.frameworkVersion} adopted={adoptedFrameworkVersion(framework)} />
          : <span className="dw-fw-badge" data-missing>未绑定框架</span>}</span>
      </div>
    </footer>
  </SurfaceCard>;
}

function DesignBoardCard({ board, projectId, theme }: { board: DesignBoardEntry; projectId: string; theme: DesignTheme }) {
  const boardHref = '/design?' + new URLSearchParams({ project: projectId, board: board.id });
  const isTeam = effectiveBoardVisibility(board) === 'team';
  const isAgentDraft = !isTeam && isAgentAuthoredBoard(board);
  const visLabel = isTeam
    ? (board.teamLabel ? `团队 · ${board.teamLabel}` : '团队共享')
    : isAgentDraft
      ? '智能体草稿'
      : '个人画板';
  return (
    <SurfaceCard surfaceId={`board:${board.id}`} detailHref={boardHref} className="dw-design-card" data-kind="board" data-vis={isTeam ? 'team' : 'personal'} data-testid={`board-card-${board.id}`}>
      <div className="dw-thumb">
        <BoardMiniThumbnail board={board} theme={theme} />
        <Link className="dw-card-cover" to={boardHref} aria-label={'打开画板 ' + board.title} />
        <span className="dw-card-new db-board-tag"><BoardCanvasGlyph size={11} />画板 · {board.frames.length} 屏</span>
      </div>
      <footer>
        <div className="dw-card-heading">
          <Link className="dw-card-title" to={boardHref} title={board.title}>{board.title}</Link>
        </div>
        <div className="dw-card-meta">
          <span className="db-board-status"><BoardCanvasGlyph size={12} />自由画板 · {board.frames.length} 屏</span>
          {board.referencedByDesignId ? (
            <Link
              className="db-ref-inline"
              data-testid={`referenced-by-chip-${board.id}`}
              to={'/design?' + new URLSearchParams({ project: projectId, design: board.referencedByDesignId })}
            >
              <Link2 size={11} />被 {board.referencedByDesignId} 引用
            </Link>
          ) : (
            <span className="db-vis-pill" data-vis={isTeam ? 'team' : 'personal'} data-testid={`board-vis-pill-${board.id}`}>
              {isTeam ? <Users size={11} /> : <Lock size={11} />}
              {visLabel}
            </span>
          )}
        </div>
        <div className="dw-card-provenance">
          <span className="dw-card-person" title={board.ownerLabel ?? board.author.label}>{(board.ownerLabel ?? board.author.label).slice(0, 1)}</span>
          <code>{board.id}</code>
          <small className="dw-card-framework">{board.deviceHint}</small>
          {!board.referencedByDesignId && <time className="db-board-meta-time" dateTime={board.updatedAt}>{designDate(board.updatedAt)}</time>}
        </div>
      </footer>
    </SurfaceCard>
  );
}

const frameworkDrawer = cardSnapshot<string>();

export function DesignLibrary({ workspace, boards = [], kindFilter = 'all', query, onChange, mode, viewer, frameworkList, onFramework, onReview, onLarge, headerActions, command, onOpenTutorial }: {
  workspace: DesignWorkspace;
  boards?: DesignBoardEntry[];
  kindFilter?: LibraryKindFilter;
  query: LibraryQuery; onChange: (fields: Record<string, string>) => void;
  mode: 'cards' | 'list'; viewer: DesignViewerState; frameworkList: boolean;
  onFramework: (id: string, tab?: (typeof frameworkTabs)[number]) => void;
  onReview: (entry: DesignEntry, comment: DesignComment, version: DesignVersion) => void; onLarge: CardProps['onLarge'];
  headerActions?: ReactNode;
  command?: DesignCommand;
  onOpenTutorial?: () => void;
}) {
  const theme = usePageTheme();
  const { frameworks, permissions, projectId } = workspace;
  const systems = workspace.systems ?? [];
  const requirements = workspace.requirements ?? [];
  const exampleVersions = new Set(frameworks.flatMap(row => row.versions.flatMap(revision => {
    const example = charterOf(revision)?.example;
    return example ? [example.designId + '/' + example.version] : [];
  })));
  const designBriefs = new Set(requirements.map(row => row.designKey));
  const drafts = workspace.designs.filter(row => !exampleVersions.has(row.id + '/' + latestDesign(row).version)
    || row.reviewRequested || row.pullRequest || row.frozen !== undefined || designBriefs.has(row.designKey ?? '')).sort((a, b) =>
    latestDesign(b).createdAt.localeCompare(latestDesign(a).createdAt) || a.id.localeCompare(b.id));
  const system = systems.find(row => row.id === query.system);
  const module = system?.modules.find(row => row.id === query.module);
  const systemModules = systems.flatMap(owner => owner.modules.map(row => ({ owner, module: row })));
  const tags = [...new Set(drafts.flatMap(row => latestDesign(row).tags).filter(t => !/^board:/i.test(t)))].sort();
  const scopeMatches = (ref?: DesignModuleRef) => (!query.system || ref?.systemId === query.system)
    && (!query.module || ref?.moduleId === query.module);
  const inScope = (entry: DesignEntry) => scopeMatches(entry.scope) || entry.scope?.related?.some(scopeMatches);
  const boardInScope = (board: DesignBoardEntry) => scopeMatches(board.scope) || board.scope?.related?.some(scopeMatches);
  const tasks = new Map<string, CardTask>();
  for (const entry of drafts) {
    const head = latestDesign(entry);
    const href = draftHref(entry);
    // 能管理整个项目不等于每份稿件的处理人。失败项仍可从状态筛选和验收页查看。
    const canManage = !permissions.human && head.publisher.id === permissions.actorId;
    const review = permissions.review ? openReviews(entry).find(row => row.comment.author.id === permissions.actorId) : undefined;
    const canReview = entry.reviewRequested && permissions.review && entry.reviewers?.some(row => row.id === permissions.actorId);
    const failed = canManage ? failedBaseline(entry) : undefined;
    if (entry.control?.mine && entry.control.state === 'waiting' && entry.control.control?.holder.id === permissions.actorId) tasks.set(entry.id, { label: '收到，开始做', href });
    else if (review) tasks.set(entry.id, { label: '核对评审回复', open: () => onReview(entry, review.comment, review.version) });
    else if (canReview) tasks.set(entry.id, { label: '评审 V' + head.version, href });
    else if (failed !== undefined) tasks.set(entry.id, { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
  }
  const attention = (entry: DesignEntry) => tasks.has(entry.id);
  const groupOf = (entry: DesignEntry) => latestDesign(entry).group ?? '未分组';
  const folderOf = (entry: DesignEntry) => entry.scope ? scopeKey(entry.scope) : groupOf(entry);
  const boardFolderOf = (board: DesignBoardEntry) => board.scope ? scopeKey(board.scope) : (board.group ?? '未分组');
  const folders = new Map<string, { name: string; entries: DesignEntry[]; boards: DesignBoardEntry[]; scope?: DesignModuleRef }>();
  for (const { owner, module: child } of systemModules) {
    const ref = { systemId: owner.id, moduleId: child.id };
    if (scopeMatches(ref)) folders.set(scopeKey(ref), { name: child.name, entries: [], boards: [], scope: ref });
  }
  for (const row of drafts.filter(inScope)) {
    const key = folderOf(row);
    const folder = folders.get(key);
    if (folder) folder.entries.push(row);
    else if (!row.scope) folders.set(key, { name: key, entries: [row], boards: [] });
  }
  // 个人画板隔离：共享《设计》主页文件夹仅汇总已共享到团队（或已被正式设计稿引用）的画板，个人草稿画板不污染团队公共文件夹
  for (const board of boards.filter(boardInScope)) {
    if (effectiveBoardVisibility(board) !== 'team') continue;
    const key = boardFolderOf(board);
    const folder = folders.get(key);
    if (folder) folder.boards.push(board);
    else folders.set(key, { name: board.group ?? key, entries: [], boards: [board], scope: board.scope });
  }
  const requirementFolder = (brief: typeof requirements[number]) => brief.scope ? scopeKey(brief.scope) : legacyRequirementGroup(brief, drafts);
  for (const brief of requirements) {
    if (brief.scope || !scopeMatches(brief.scope)) continue;
    const key = requirementFolder(brief);
    if (!folders.has(key)) folders.set(key, { name: key, entries: [], boards: [] });
  }
  const scoped = drafts.filter(inScope);
  const selectedDesigns = scoped.filter(row => {
    const head = latestDesign(row);
    const state = designStatus(row);
    const matchesStatus = query.status === 'attention' ? attention(row)
      : query.status === 'active' ? Boolean(row.pullRequest && state !== 'review' && state !== 'passed')
      : query.status === 'frozen' ? row.frozen !== undefined
      : query.status === 'signed' ? state === 'passed'
      : !query.status || query.status === 'all' || state === query.status;
    return matchesStatus && (!query.group || groupOf(row) === query.group || folderOf(row) === query.group)
      && (!query.tag || head.tags.includes(query.tag)) && (!query.framework || head.framework === query.framework)
      && normalize([head.title, row.id, groupOf(row), folders.get(folderOf(row))?.name, ...head.tags,
        row.pullRequest ? 'PR #' + row.pullRequest : ''].join(' ')).includes(normalize(query.search.trim()));
  });
  const selectedBoards = boards.filter(boardInScope).filter(board => {
    if (query.status && query.status !== 'all') return false;
    if (query.tag || query.framework) return false;
    const matchesGroup = !query.group || (board.group ?? '未分组') === query.group || boardFolderOf(board) === query.group;
    return matchesGroup && normalize([board.title, board.id, board.group, board.deviceHint, ...board.frames.map(f => f.title)].join(' '))
      .includes(normalize(query.search.trim()));
  });

  const [boardScope, setBoardScope] = useState<'all' | 'mine' | 'team' | 'agent'>('all');
  const hasAnyBoards = boards.length > 0 || kindFilter !== 'all';
  const showDesigns = kindFilter !== 'board';
  const showBoards = kindFilter !== 'design';
  const selected = showDesigns ? selectedDesigns : [];
  const visibleBoards = showBoards ? selectedBoards : [];

  const mineBoards = selectedBoards.filter(b => isBoardOwnedByActor(b, permissions.actorId, permissions.ownerUserId));
  const teamBoards = selectedBoards.filter(b => effectiveBoardVisibility(b) === 'team');
  const agentDraftBoards = selectedBoards.filter(b => effectiveBoardVisibility(b) === 'personal' && isAgentAuthoredBoard(b));
  const myPersonalBoards = visibleBoards.filter(
    b => effectiveBoardVisibility(b) === 'personal' && isBoardOwnedByActor(b, permissions.actorId, permissions.ownerUserId),
  );
  const filteredTabBoards =
    boardScope === 'mine'
      ? visibleBoards.filter(b => isBoardOwnedByActor(b, permissions.actorId, permissions.ownerUserId))
      : boardScope === 'team'
        ? visibleBoards.filter(b => effectiveBoardVisibility(b) === 'team')
        : boardScope === 'agent'
          ? visibleBoards.filter(b => effectiveBoardVisibility(b) === 'personal' && isAgentAuthoredBoard(b))
          : visibleBoards;

  const pending = showDesigns ? selected.filter(attention) : [];
  const recentDesigns = showDesigns ? selected.filter(row => !attention(row)) : [];
  // 共享主页「最近更新」仅混排团队共享画板（effectiveBoardVisibility === 'team'），个人草稿不干扰团队成员
  const sharedRecentBoards = visibleBoards.filter(b => effectiveBoardVisibility(b) === 'team');
  const mixedRecent: Array<{ kind: 'design'; at: string; entry: DesignEntry } | { kind: 'board'; at: string; board: DesignBoardEntry }> = [
    ...recentDesigns.map(entry => ({ kind: 'design' as const, at: latestDesign(entry).createdAt, entry })),
    ...sharedRecentBoards.map(board => ({ kind: 'board' as const, at: board.updatedAt, board })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, hasAnyBoards ? 6 : 4);

  const awaitingDraft = (row: typeof requirements[number]) => !drafts.some(entry => entry.designKey === row.designKey);
  const openBriefs = showDesigns ? requirements.filter(row => scopeMatches(row.scope) && awaitingDraft(row)
    && (!query.group || requirementFolder(row) === query.group)) : [];
  const matchesBrief = (row: typeof requirements[number]) => !query.tag && !query.framework
    && normalize([row.title, row.designKey, requirementFolder(row)].join(' ')).includes(normalize(query.search.trim()));
  const myBriefs = permissions.write ? openBriefs.filter(row => row.assignee && row.assignee.id === permissions.actorId) : [];
  const pendingBriefs = myBriefs.filter(matchesBrief);
  const unassigned = openBriefs.filter(row => !row.assignee);
  const teamBriefs = unassigned.filter(matchesBrief);
  const attentionOnly = showDesigns && query.status === 'attention';
  const teamOnly = showDesigns && query.status === 'unassigned';
  const pendingTotal = pending.length + pendingBriefs.length;
  const home = kindFilter !== 'board' && !query.search.trim() && (!query.status || query.status === 'all') && !query.group && !query.tag && !query.framework && !query.module;
  const statusGroups = query.module || query.group;
  const sections = new Map<string, DesignEntry[]>();
  for (const row of selected) {
    const key = statusGroups ? designStatus(row) : folderOf(row);
    if (!sections.has(key)) sections.set(key, []);
    sections.get(key)!.push(row);
  }
  function draftHref(entry: DesignEntry) {
    const params = new URLSearchParams({ project: projectId, design: entry.id });
    if (query.system && query.module) { params.set('system', query.system); params.set('module', query.module); }
    else if (query.group) params.set('group', query.group);
    return '/design?' + params;
  }
  const openFolder = (key: string, scope?: DesignModuleRef) => onChange({ group: scope ? '' : key,
    system: scope?.systemId ?? query.system, module: scope?.moduleId ?? '', view: '' });
  const folderTitle = (key: string) => folders.get(key)?.name ?? key;
  const folderRequirements = (key: string) => requirements.filter(row => requirementFolder(row) === key);
  const folderBriefs = statusGroups && showDesigns
    ? folderRequirements(module && system ? scopeKey({ systemId: system.id, moduleId: module.id }) : query.group)
    : [];
  const populatedFolders = [...folders].filter(([key, row]) => row.entries.length || row.boards.length || folderRequirements(key).length);
  const layout = mode === 'cards' ? 'dw-card-grid' : 'dw-list';
  const renderCard = (entry: DesignEntry) => <DesignCard key={entry.id} entry={entry} workspace={workspace}
    theme={theme} viewer={viewer} href={draftHref(entry)} onLarge={onLarge} task={tasks.get(entry.id)} showKindBadge={hasAnyBoards} />;
  const cardGrid = (rows: DesignEntry[]) => <div className={layout}>{rows.map(renderCard)}</div>;
  const filters = [
    ['status', query.status && query.status !== 'all' ? libraryStatuses.find(([id]) => id === query.status)?.[1] ?? legacyStatuses[query.status] : ''],
    ['tag', query.tag && '#' + query.tag],
    ['framework', query.framework && (frameworks.find(row => row.id === query.framework)?.versions.at(-1)?.title ?? query.framework)],
  ].filter(([, label]) => label);
  const visibleFrameworkIds = new Set(system ? [system.framework, ...system.modules.filter(row => !module || row.id === module.id).map(row => row.framework),
    ...scoped.map(row => latestDesign(row).framework)] : frameworks.map(row => row.id));
  const visibleFrameworks = frameworks.filter(row => visibleFrameworkIds.has(row.id));
  const previousDrawer = frameworkDrawer.usePrevious();
  const [frameworksOpen, setFrameworksOpen] = useState(previousDrawer === workspace.projectId);
  frameworkDrawer.useRemember(frameworksOpen ? workspace.projectId : undefined);
  const frameworkTiles = (surface: 'drawer' | 'page' | 'tile') => visibleFrameworks.map(row => {
    const latest = row.versions.at(-1)!;
    const charter = charterOf(latest);
    const used = frameworkUses(row.id, drafts);
    const adopted = adoptedFrameworkVersion(row);
    const outdated = adopted === undefined ? 0 : used.filter(({ binding }) => binding.frameworkVersion !== undefined && binding.frameworkVersion < adopted).length;
    if (surface !== 'tile') return <SurfaceCard asChild key={row.id} surfaceId={`framework:${row.id}:${surface}`}><button type="button" className="dw-surface dw-framework-card dw-fwc" data-framework={row.id}
      title={charter?.intent} onClick={() => onFramework(row.id)}>
      <span className="dw-fwc-preview"><FrameworkPreview material={latest.material} ruleCount={latest.libraryRuleCount} /></span>
      <span className="dw-fwc-info">
        <strong>{latest.title}</strong>
        <span className="dw-fwc-meta"><FrameworkStatus revision={latest} /><code>{row.id} v{latest.version}</code>
          <em>{used.length} 份稿件{outdated ? ` · ${outdated} 份可升级` : ''}</em></span>
      </span>
    </button></SurfaceCard>;
    return <SurfaceCard asChild key={row.id} surfaceId={`framework:${row.id}:${surface}`}><button type="button" className="dw-surface dw-fw-tile" onClick={() => onFramework(row.id)}>
      <span className="dw-row"><FrameworkBadge id={row.id} version={latest.version} compact /><FrameworkStatus revision={latest} /></span>
      <strong>{latest.title}</strong>
      <small>{charter?.intent ?? '还没有写设计初衷'}</small><small>{used.length} 份稿件在用</small>
    </button></SurfaceCard>;
  });

  const totalDesignCount = selectedDesigns.length;
  const totalBoardCount = selectedBoards.length;

  return <>
    <div className="dw-library-bar dw-row">
      <div className="dw-row dw-library-scope">
        <h1>{frameworkList ? '框架' : module?.name ?? (query.group ? folderTitle(query.group) : '设计')}</h1>
        {!frameworkList && (module || query.group) && <button type="button" className="ep-text-button"
          onClick={() => onChange({ group: '', module: '', view: '' })}>全部文件夹</button>}
        {systems.length > 0 && <select value={query.system} aria-label="所属系统" onChange={event => onChange({ system: event.target.value, module: '', group: '' })}>
          <option value="">全部系统</option>{systems.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>}
        {system && <select value={query.module} aria-label="所属模块" onChange={event => onChange({ module: event.target.value, group: '' })}>
          <option value="">全部模块</option>{system.modules.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>}
        {!frameworkList && hasAnyBoards && (
          <div className="dw-segments" aria-label="内容类型">
            <button
              type="button"
              data-testid="filter-kind-all"
              aria-pressed={kindFilter === 'all'}
              onClick={() => onChange({ kind: '' })}
            >
              全部 {totalDesignCount + totalBoardCount}
            </button>
            <button
              type="button"
              data-testid="filter-kind-design"
              aria-pressed={kindFilter === 'design'}
              onClick={() => onChange({ kind: 'design' })}
            >
              稿件 {totalDesignCount}
            </button>
            <button
              type="button"
              data-testid="filter-kind-board"
              aria-pressed={kindFilter === 'board'}
              onClick={() => onChange({ kind: 'board' })}
            >
              <BoardCanvasGlyph size={12} />
              画板 {totalBoardCount}
            </button>
          </div>
        )}
        {!frameworkList && filters.length > 0 && <div className="dw-filter-chips" aria-label="已选筛选">
          {filters.map(([field, label]) => <button type="button" key={field} onClick={() => onChange(field === 'framework'
            ? { framework: '', frameworkFilter: '' } : field === 'status' ? { status: '', filter: '' } : { [field!]: '' })} aria-label={'清除 ' + label}>
            {label}<X size={12} /></button>)}
        </div>}
      </div>
      {!frameworkList && <div className="dw-tools dw-right">
        <label className="dw-search"><Search /><input aria-label={hasAnyBoards ? '搜索稿件与画板' : '搜索稿件'} placeholder={hasAnyBoards ? '搜稿件、画板或 PR' : '搜名称、文件夹、编号或 PR'} value={query.search}
          onChange={event => onChange({ q: event.target.value })} /></label>
        <select value={query.status || 'all'} aria-label="状态" onChange={event => onChange({ status: event.target.value === 'all' ? '' : event.target.value, filter: '' })}>
          {libraryStatuses.map(([value, label]) => {
            if (value === 'unassigned' && !unassigned.length && !teamOnly) return null;
            const count = value === 'attention' ? scoped.filter(attention).length + myBriefs.length
              : value === 'unassigned' ? unassigned.length : 0;
            return <option key={value} value={value}>{label}{count > 0 ? ' ' + count : ''}</option>;
          })}
          {Object.hasOwn(legacyStatuses, query.status) && <option value={query.status}>{legacyStatuses[query.status]}</option>}
        </select>
        {tags.length > 0 && <select value={query.tag} aria-label="标签" onChange={event => onChange({ tag: event.target.value })}>
          <option value="">标签</option>{tags.map(value => <option key={value}>{value}</option>)}</select>}
        <div className="dw-segments" aria-label="稿件布局">
          <button aria-pressed={mode === 'cards'} type="button" onClick={() => onChange({ mode: '' })} aria-label="卡片墙"><Grid2X2 /></button>
          <button aria-pressed={mode === 'list'} type="button" onClick={() => onChange({ mode: 'list' })} aria-label="列表"><List /></button>
        </div>
        {<button type="button" className="ep-button dw-fw-open" data-action="frameworks" aria-expanded={frameworksOpen}
          aria-label={`框架 ${visibleFrameworks.length}`}
          onClick={() => setFrameworksOpen(true)}><Layers />框架<small>{visibleFrameworks.length}</small></button>}
        {headerActions}
      </div>}
    </div>
    {frameworksOpen && !frameworkList && <>
      <div className="dw-fw-scrim" aria-hidden="true" onClick={() => setFrameworksOpen(false)} />
      <aside className="dw-fw-drawer" role="dialog" aria-modal="true" aria-label="框架">
        <header><h2>框架<small>{visibleFrameworks.length}</small></h2>
          <button type="button" className="ep-button ep-icon-button" aria-label="关闭" onClick={() => setFrameworksOpen(false)}><X /></button></header>
        <p className="dw-muted">稿件按框架出稿：框架定公共壳、令牌和规则，门禁按它检查。</p>
        <div className="dw-fw-drawer-list">{frameworkTiles('drawer')}</div>
        <button type="button" className="ep-link" onClick={() => { setFrameworksOpen(false); onChange({ view: 'frameworks', framework: '', frameworkFilter: '' }); }}>打开框架页</button>
        <div className="dw-fw-ways"><Link className="ep-link" to={designWayLibraryPath(workspace.projectId)} onClick={() => setFrameworksOpen(false)}>验收方式</Link></div>
      </aside>
    </>}
    <div className="dw-gallery dw-library" data-board-screen="library" data-mixed-library={hasAnyBoards || undefined}>
      {frameworkList ? (visibleFrameworks.length ? <DesignFrameworkHub workspace={workspace} frameworks={visibleFrameworks} designs={drafts} command={command} onSelectFramework={onFramework} />
        : <p className="dw-placeholder">此范围还没有已登记的设计框架。</p>)
        : <>
          {(home || attentionOnly) && pendingTotal > 0 && <section aria-label="等你处理" data-testid="section-attention">
            <h2>等你处理 <small>{pendingTotal}</small></h2>
            <div className={layout}>
              {pending.map(renderCard)}
              {pendingBriefs.map(brief => <SurfaceCard asChild key={brief.designKey} surfaceId={`brief:${brief.designKey}`}>
                <Link className="dw-design-card dw-brief-card"
                to={'/design?' + new URLSearchParams({ project: projectId, brief: brief.designKey })}>
                <span className="dw-thumb">
                  {isNewDesignRequirement(brief, viewer) && <small className="dw-card-new">新需求</small>}
                  <Folder size={24} aria-hidden />
                </span>
                <footer>
                  <div className="dw-card-heading"><strong className="dw-card-title">{brief.title}</strong></div>
                  <div className="dw-card-meta"><span className="dw-status">待出稿</span><time dateTime={brief.sharedAt}>{designDate(brief.sharedAt)}</time></div>
                  <div className="dw-card-provenance"><small>{brief.assignee?.label ?? '等设计方认领'}</small></div>
                </footer>
                </Link>
              </SurfaceCard>)}
            </div>
          </section>}
          {attentionOnly && !pendingTotal && <p className="dw-placeholder">当前范围没有等你处理的事项。</p>}
          {teamOnly && (teamBriefs.length
            ? <DesignRequirementList workspace={workspace} viewer={viewer} requirements={teamBriefs} />
            : <p className="dw-placeholder">当前范围没有待认领的需求。</p>)}
          {home && mixedRecent.length > 0 && <section aria-label="最近更新" data-testid="section-recent">
            <h2>最近更新</h2>
            <div className={layout} data-testid="recent-mixed-grid">
              {mixedRecent.map(item => item.kind === 'design'
                ? renderCard(item.entry)
                : <DesignBoardCard key={item.board.id} board={item.board} projectId={projectId} theme={theme} />)}
            </div>
          </section>}
          {home && kindFilter === 'all' && myPersonalBoards.length > 0 && (
            <section aria-label="我的个人画板" data-testid="section-personal-boards">
              <div className="db-personal-sec-head">
                <h2>我的个人画板 <small>{myPersonalBoards.length}</small></h2>
                <span className="db-personal-sec-hint">
                  免申请权限 · 仅自己列表可见，不打扰团队主页 · 定向后可在画板内一键共享到团队
                  {onOpenTutorial && (
                    <>
                      {' · '}
                      <button type="button" className="db-inline-guide-link" data-testid="personal-boards-guide-link" onClick={onOpenTutorial}>
                        新人三步指南
                      </button>
                    </>
                  )}
                </span>
              </div>
              <div className={layout}>
                {myPersonalBoards.slice(0, 4).map(board => (
                  <DesignBoardCard key={board.id} board={board} projectId={projectId} theme={theme} />
                ))}
              </div>
            </section>
          )}
          {home && populatedFolders.length > 0 && <section aria-label="文件夹" data-testid="section-folders">
            <h2>文件夹 <small>{populatedFolders.length}</small></h2>
            <div className="dw-card-grid">{populatedFolders.map(([key, folder]) => {
              const waiting = folder.entries.filter(attention).length;
              const waitingDraft = folderRequirements(key).filter(awaitingDraft).length;
              const newVersions = folder.entries.filter(row => newDesignLabel(row, viewer)).length;
              const totalCount = folder.entries.length + folder.boards.length;
              const counts = [
                folder.entries.length > 0 && `${folder.entries.length} 份${hasAnyBoards ? '设计稿' : '稿件'}`,
                folder.boards.length > 0 && `${folder.boards.length} 张画板`,
              ].filter(Boolean).join(' · ');
              const previews = folder.entries.slice(0, 2);
              const boards = folder.boards.slice(0, 2);
              const tone = ['sage', 'sand', 'slate'][Math.abs([...key].reduce((n, c) => (31 * n + c.charCodeAt(0)) | 0, 0)) % 3];
              return <button className="dw-folder dw-surface" type="button" key={key} data-tone={tone}
                onClick={() => openFolder(key, folder.scope)}>
                <span className="dw-folder-art" data-count={previews.length + boards.length}>
                  {previews.map(row => <span key={row.id}><DesignCover projectId={projectId} entry={row} version={latestDesign(row)}
                    theme={theme} pending={workspace.coverPending} richFallback={hasAnyBoards || isPrototypeBuild()} /></span>)}
                  {boards.map(board => <span key={board.id}><BoardMiniThumbnail board={board} theme={theme} /></span>)}
                  {newVersions > 0 && <small className="dw-card-new">{newVersions} 份新</small>}
                </span>
                <span className="dw-folder-title"><strong title={folder.name}>{folder.name}</strong>{totalCount > 0 && <small>{totalCount} 项</small>}</span>
                <span className="dw-folder-meta">
                  {counts && <small>{counts}</small>}
                  {waiting > 0 && <small>{waiting} 件等你处理</small>}
                  {waitingDraft > 0 && <small>{waitingDraft} 份待出稿</small>}
                </span>
              </button>;
            })}</div>
          </section>}
          {!home && !attentionOnly && !teamOnly && <>
            {module?.note && <p className="dw-muted">{module.note}</p>}
            {folderBriefs.length > 0 && <DesignRequirementList workspace={workspace} viewer={viewer} requirements={folderBriefs} />}
            {kindFilter === 'board' && visibleBoards.length > 0 && (
              <div className="db-board-scope-bar" role="toolbar" aria-label="画板归属筛选" data-testid="board-scope-toolbar">
                <div className="dw-segments">
                  <button
                    type="button"
                    data-testid="board-scope-all"
                    aria-pressed={boardScope === 'all'}
                    onClick={() => setBoardScope('all')}
                  >
                    全部可见 {selectedBoards.length}
                  </button>
                  <button
                    type="button"
                    data-testid="board-scope-mine"
                    aria-pressed={boardScope === 'mine'}
                    onClick={() => setBoardScope('mine')}
                  >
                    我的画板 {mineBoards.length}
                  </button>
                  <button
                    type="button"
                    data-testid="board-scope-team"
                    aria-pressed={boardScope === 'team'}
                    onClick={() => setBoardScope('team')}
                  >
                    团队共享 {teamBoards.length}
                  </button>
                  {agentDraftBoards.length > 0 && (
                    <button
                      type="button"
                      data-testid="board-scope-agent"
                      aria-pressed={boardScope === 'agent'}
                      onClick={() => setBoardScope('agent')}
                    >
                      智能体草稿 {agentDraftBoards.length}
                    </button>
                  )}
                </div>
                <span className="db-personal-sec-hint">新建画板免申请权限，默认归属个人不干扰他人；需团队协同评审时在画板顶栏一键切换「共享到团队」</span>
              </div>
            )}
            {!selected.length && !filteredTabBoards.length && !folderBriefs.length && <p className="dw-placeholder">{hasAnyBoards ? '这个范围没有匹配的设计稿或画板。' : '这个范围没有匹配的稿件。'}</p>}
            {filteredTabBoards.length > 0 && <section aria-label="自由画板">
              <h2>自由画板 <small>{filteredTabBoards.length}</small></h2>
              <div className={layout}>
                {filteredTabBoards.map(board => <DesignBoardCard key={board.id} board={board} projectId={projectId} theme={theme} />)}
              </div>
            </section>}
            {[...sections].map(([key, rows]) => <section key={key}>
              <h2>{statusGroups ? statusNames[key as keyof typeof statusNames] : <button type="button" className="ep-text-button"
                onClick={() => openFolder(key, folders.get(key)?.scope)}>{folderTitle(key)}</button>} <small>{rows.length}</small></h2>
              {cardGrid(rows)}
            </section>)}
          </>}
          {module && visibleFrameworks.length > 0 && <section className="dw-fw-strip" aria-label="适用框架">
            <h2>适用框架 <small>{visibleFrameworks.length}</small></h2><div>{frameworkTiles('tile')}</div>
          </section>}
          {home && !pendingTotal && !populatedFolders.length && !selected.length && !visibleBoards.length && <p className="dw-placeholder">{system ? '此系统还没有稿件。' : '此项目还没有稿件。'}可以发布第一版设计，或从需求开始。</p>}
        </>}
    </div>
  </>;
}
