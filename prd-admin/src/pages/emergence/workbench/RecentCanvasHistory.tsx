import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createStore } from 'zustand';
import { getEmergenceTree } from '@/services';
import type { EmergenceTreeSummary } from '@/services/contracts/emergence';
import { DirectionMap } from './DirectionMap';
import { Sky } from './FlatArt';
import { HistoryGrid, type CanvasPreview } from './HistoryDialog';
import { kidsOf, ORIGIN, rootsOf, toSession, type Session } from './model';
import { CanvasWorkbench, useWorkbench } from './store';
import { inBand, shelfOf } from './treeLayout';

const version = (item: EmergenceTreeSummary) => `${item.id}|${item.updatedAt}`;
export type CanvasPreviewCache = Map<string, CanvasPreview>;

/** 只有一支且已经展开时，封面取这支和它的下一层。多支时取原点和第一层。 */
function captureArea(session: Session) {
  const roots = rootsOf(session);
  const branch = roots.length === 1 && kidsOf(session, roots[0].id).length > 0 ? roots[0].id : undefined;
  const directions = branch ? kidsOf(session, branch) : session.directions.filter(inBand);
  const nodes = new Set([branch ?? ORIGIN, ...directions.map(d => d.id)]);
  if (branch && session.works.some(work => work.nodeId === branch)) nodes.add(shelfOf(branch));
  return { branch, nodes };
}

async function captureCanvas(element: HTMLElement) {
  const { toCanvas } = await import('html-to-image');
  // 截图时 SVG 的子元素会随整张 SVG 克隆，类名对应的样式需要先写入线条。
  for (const path of element.querySelectorAll<SVGPathElement>('.emw-strand')) {
    const style = getComputedStyle(path);
    for (const property of ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap']) {
      path.style.setProperty(property, style.getPropertyValue(property));
    }
  }
  for (const star of element.querySelectorAll<SVGElement>('.emw-sky :is(circle, path)')) {
    star.style.opacity = getComputedStyle(star).opacity;
  }
  const canvas = await toCanvas(element, {
    pixelRatio: 2,
    skipFonts: true,
    // 作品若引用远端图片，封面只保留真实画布上的卡片和文字。
    filter: node => !(node instanceof HTMLImageElement) || /^(data:|blob:)/.test(node.src) || new URL(node.src, location.href).origin === location.origin,
  });
  return new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', .88));
}

function Capture({ session, onComplete }: { session: Session; onComplete: (preview?: CanvasPreview) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const started = useRef(false), mounted = useRef(false);
  const [store] = useState(() => createStore(() => ({ ...useWorkbench.getInitialState(), session, expandAll: false })));
  const area = useMemo(() => captureArea(session), [session]);
  useEffect(() => {
    mounted.current = true;
    const timer = window.setTimeout(() => onComplete(), 6500);
    return () => { mounted.current = false; window.clearTimeout(timer); };
  }, [onComplete]);

  const onFramed = useCallback(() => {
    if (!stage.current || started.current) return;
    started.current = true;
    const cards = Array.from(stage.current.querySelectorAll('.react-flow__node-emergence'))
      .filter(card => card.getAttribute('data-id') !== area.branch)
      .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
    const description = cards.map(card => card.querySelector('h3')?.textContent).join('、');
    void captureCanvas(stage.current).then(image => {
      if (mounted.current) onComplete(image ? { image, description } : undefined);
    }).catch(() => { if (mounted.current) onComplete(); });
  }, [area.branch, onComplete]);
  const capture = useMemo(() => ({ nodes: area.nodes, branch: area.branch, onFramed }), [area, onFramed]);

  return <div className="emw-capture-dock" aria-hidden="true" ref={element => { element?.setAttribute('inert', ''); }}>
    <div ref={stage} className="emw emw-capture" data-mode="map">
      <Sky />
      <CanvasWorkbench.Provider value={store}><DirectionMap session={session} capture={capture} /></CanvasWorkbench.Provider>
    </div>
  </div>;
}

export function RecentCanvasHistory({ cache, items, onOpen, onRemove }: {
  cache: CanvasPreviewCache;
  items: EmergenceTreeSummary[];
  onOpen: (id: string) => void;
  onRemove: (item: EmergenceTreeSummary) => void;
}) {
  const [attempted, setAttempted] = useState<ReadonlySet<string>>(new Set());
  const [job, setJob] = useState<{ key: string; session: Session }>();
  const item = items.find(row => row.directions > 0 && !cache.has(version(row)) && !attempted.has(version(row)));
  const id = item?.id, key = item && version(item);
  useEffect(() => {
    // 只保留首页当前展示的版本。中间一张被删除时，最早生成的截图仍可能排在第一张。
    const visible = new Set(items.map(version));
    for (const cached of cache.keys()) if (!visible.has(cached)) cache.delete(cached);
    setAttempted(previous => {
      const retained = [...previous].filter(entry => visible.has(entry));
      return retained.length === previous.size ? previous : new Set(retained);
    });
  }, [cache, items]);

  const finish = useCallback((preview?: CanvasPreview) => {
    if (!key) return;
    if (preview) cache.set(key, preview);
    setJob(undefined);
    setAttempted(previous => new Set(previous).add(key));
  }, [cache, key]);

  useEffect(() => {
    if (!id || !key) return;
    let current = true;
    // 一次只渲染一棵老画布，让首页先完成自己的渲染。
    const task = window.setTimeout(() => {
      void getEmergenceTree(id).then(result => {
        if (!current) return;
        if (!result.success || !result.data.canEdit) { finish(); return; }
        const session = toSession(result.data);
        if (!session.origin || !session.directions.length) { finish(); return; }
        setJob({ key, session: { ...session, canEdit: false, run: undefined } });
      }).catch(() => { if (current) finish(); });
    }, 0);
    return () => { current = false; window.clearTimeout(task); };
  }, [finish, id, key]);

  return <>
    <HistoryGrid row items={items} previews={new Map(items.map(row => [row.id, cache.get(version(row))]))} onOpen={onOpen} onRemove={onRemove} />
    {job && job.key === key && <Capture key={key} session={job.session} onComplete={finish} />}
  </>;
}
