import { createContext, memo, useContext, useMemo, type ReactNode } from 'react';
import { AppWindow, FileCheck2, PanelsTopLeft, type LucideIcon } from 'lucide-react';
import { previewableAiStreamHtml } from '@/components/web-hosting/siteEditPreview';
import { resultUrl, type CanvasView, type Delivery } from './builderDelivery';
import { TeachingLinks } from './TeachingBridge';
import { LiveEntry } from './LiveEntry';

type ResultView = Exclude<CanvasView, 'idea'>;
type Open = (nodeId: string, view: ResultView) => void;
type Result = {
  view: ResultView; label: string; status: string; title: string; icon: LucideIcon;
  pages?: { title: string; html: string }[];
  teach?: { title: string; version: number };
};
type Shelves = ReadonlyMap<string, readonly Result[]>;
const empty: Shelves = new Map();
const ShelfContext = createContext<{ shelves: Shelves; onOpen: Open } | null>(null);

/** 只展示当前树已经核实的成果。定稿是这份设计的状态，不再额外挂一份。 */
function results({ board, design, confirmed, previewUrl, previewHtml }: Delivery) {
  const items: Result[] = [];
  const selected = board?.frames.findIndex(f => f.id === design?.frameId) ?? -1;
  if (board) items.push({
    view: 'board', label: '草稿画板', status: confirmed && selected >= 0
      ? `${board.frames.length} 版 · 选 ${selected === 0 ? 'A' : 'B'}`
      : `${board.frames.length} 版 · R${board.revision}`, icon: PanelsTopLeft,
    title: `${board.boardId} · 起稿 R${board.revision} · ${board.frames.map(f => f.title).join('、')}`, pages: board.frames,
  });
  if (design) {
    const passed = design.checks.filter(c => c.status === 'passed').length;
    items.push({
      view: 'design', label: '设计稿', status: `V${design.version} · ${confirmed ? '已定稿' : '待定稿'}`, icon: FileCheck2,
      title: `${design.designId} · 原型检查 ${passed}/${design.checks.length} 通过`,
      pages: [{ title: design.designId, html: design.html }],
    });
  }
  // 与开发面板一致，外部预览要由用户主动打开，树上不预取目标网页。
  const url = resultUrl(previewUrl);
  if (url) {
    const host = new URL(url).host;
    items.push({
      view: 'preview', label: '成品预览', status: confirmed && design ? `来自 V${design.version}` : host, icon: AppWindow, title: host,
      pages: previewHtml ? [{ title: host, html: previewHtml }] : undefined,
      teach: previewHtml && confirmed && design ? { title: design.designId, version: design.version } : undefined,
    });
  }
  return items;
}

export function BuilderShelfProvider({ index, onOpen, children }: {
  index: ReadonlyMap<string, Delivery>; onOpen: Open; children: ReactNode;
}) {
  const shelves = useMemo(() => {
    const next = new Map<string, Result[]>();
    index.forEach((delivery, id) => {
      const items = results(delivery);
      if (items.length) next.set(id, items);
    });
    return next;
  }, [index]);
  return <ShelfContext.Provider value={{ shelves, onOpen }}>{children}</ShelfContext.Provider>;
}

export function useBuilderShelves(capture = false) {
  const context = useContext(ShelfContext);
  // 历史缩略图借同一套画布布局，不能读到当前树的个人成果。
  return capture ? empty : context?.shelves ?? empty;
}

/** 画板缩略图并排放实际画框。缩略图不运行脚本，交互留到点开后。 */
export const MiniPage = memo(function MiniPage({ html, title, columns }: { html: string; title: string; columns: number }) {
  const doc = useMemo(() => previewableAiStreamHtml(html), [html]);
  const factor = columns * 6;
  if (!doc) return null;
  return <span className="relative min-w-0 flex-1 overflow-hidden">
    <iframe title={title} srcDoc={doc} sandbox="" referrerPolicy="no-referrer" tabIndex={-1} loading="lazy"
      className="pointer-events-none absolute left-0 top-0 origin-top-left border-0"
      style={{ width: `${factor * 100}%`, height: `${factor * 100}%`, transform: `scale(${1 / factor})` }} />
  </span>;
});

export function BuilderWorks({ nodeId, place }: { nodeId: string; place: 'shelf' | 'panel' | 'list' }) {
  const context = useContext(ShelfContext);
  if (!context) return null;
  const shelf = context.shelves.get(nodeId);
  const teach = shelf?.find(item => item.teach)?.teach;
  return <>{shelf?.map(({ view, label, status, title, icon: Icon, pages }) => {
    const caption = `${label}，${status}${status === title ? '' : '，' + title}`;
    const button = <button key={view} type="button" className={place === 'list' ? 'emw-list-work' : 'nodrag min-w-0'}
      data-testid={`builder-${place}-${view}`} data-node-id={nodeId} title={caption} aria-label={caption}
      onClick={event => { event.stopPropagation(); context.onOpen(nodeId, view); }}>
      {place === 'list' ? <><Icon size={15} aria-hidden /><span>{label}</span><em>{status}</em></> : <>
        <span className="emw-thumb" aria-hidden>
          {pages?.length ? <>
            <span className="absolute inset-0 flex gap-px">{pages.map((p, i) => <MiniPage key={i} {...p} columns={pages.length} />)}</span>
            <Icon className="emw-thumb-kind" size={12} />
          </> : <span className="emw-thumb-made"><Icon size={22} /></span>}
        </span>
        <span className="min-w-0"><strong>{label}</strong><em>{status}</em></span>
      </>}
    </button>;
    return place === 'panel' ? <li className="emw-work-row" key={view}>{button}</li> : button;
  })}{teach && <>
    <TeachingLinks {...teach} nodeId={nodeId} place={place} />
    <LiveEntry nodeId={nodeId} place={place} />
  </>}</>;
}

export function BuilderListWorks({ nodeId }: { nodeId: string }) {
  return <BuilderWorks nodeId={nodeId} place="list" />;
}
