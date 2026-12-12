// 稿件库里的临时稿卡片：和正式稿件同一张卡片墙、同一套卡片样式，状态位写「临时稿」。
import { useEffect, useRef, useState } from 'react';
import { Layers, MessageSquare } from 'lucide-react';
import { Link } from 'react-router-dom';
import { apiUrl } from '@/lib/api';
import type { DesignScratchSummary } from '../../../../src/shared/design-scratch';
import type { DesignModuleRef } from '../../../../src/shared/design-workspace';
import { designDate, designPath, designPublisherLabel } from './design-ui';

export const scratchHref = (projectId: string, id: string, version?: number) =>
  '/design?' + new URLSearchParams({ project: projectId, scratch: id, ...(version ? { v: String(version) } : {}) });
export const scratchPrototype = (projectId: string, id: string, number: number, theme: 'light' | 'dark') =>
  apiUrl(`${designPath(projectId)}/scratch/${encodeURIComponent(id)}/versions/${number}?theme=${theme}`);

/** 稿件库的筛选也管临时稿：收起的不显示；状态筛选只有「全部」和「临时稿」会带上它；搜索与模块筛选同样生效 */
export function scratchInLibrary(items: readonly DesignScratchSummary[], query: { search: string; status: string; system: string; module: string; group: string; tag: string; framework: string }) {
  if (query.status && query.status !== 'all' && query.status !== 'scratch') return [];
  if (query.tag || query.framework || query.group) return [];
  const words = query.search.trim().normalize('NFKC').toLowerCase();
  const scoped = (ref?: DesignModuleRef) => (!query.system || ref?.systemId === query.system) && (!query.module || ref?.moduleId === query.module);
  return items.filter(item => item.status === 'open' && scoped(item.scope)
    && (!words || [item.title, item.id, item.excerpt].join(' ').normalize('NFKC').toLowerCase().includes(words)));
}

/** 按桌面逻辑宽度渲染最新一稿再缩到卡片里，当作封面（几何量，不随根字号缩放） */
const thumbWidth = 1280, thumbHeight = 800;
export function ScratchThumb({ src, title }: { src?: string; title: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const [scale, setScale] = useState(0);
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setScale(entry.contentRect.width / thumbWidth));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <span className="dw-scratch-thumb" ref={box}>
    {src && scale > 0 ? <iframe title={title} src={src} sandbox="allow-scripts" referrerPolicy="no-referrer" loading="lazy" tabIndex={-1} aria-hidden
      style={{ width: `${thumbWidth}px`, height: `${thumbHeight}px`, transform: `scale(${scale})` }} />
      : <span className="dw-mini-empty" aria-hidden>{src ? null : <Layers size={16} />}</span>}
  </span>;
}

export function DesignScratchCard({ projectId, item, theme, systemName }: {
  projectId: string; item: DesignScratchSummary; theme: 'light' | 'dark'; systemName?: string;
}) {
  const latest = item.versions.at(-1);
  const href = scratchHref(projectId, item.id);
  return <article className="dw-design-card" data-state="scratch" data-scratch={item.id}>
    <div className="dw-thumb">
      <ScratchThumb src={latest ? scratchPrototype(projectId, item.id, latest.number, theme) : undefined} title={item.title} />
      <Link className="dw-card-cover" to={href} aria-label={'打开临时稿 ' + item.title} />
    </div>
    <footer>
      <div className="dw-card-heading">
        <Link className="dw-card-title" to={href} title={item.title}>{item.title}</Link>
      </div>
      <div className="dw-card-meta">
        <span className="dw-status" data-state="scratch">{item.promoted ? `已转为 V${item.promoted.version}` : '临时稿'}</span>
        <time dateTime={item.updatedAt}>{designDate(item.updatedAt)}</time>
      </div>
      <div className="dw-card-provenance">
        <span className="dw-card-person" title={designPublisherLabel(item.author.label)}>{designPublisherLabel(item.author.label).slice(0, 1)}</span>
        <code>{item.versions.length ? `第 ${latest!.number} 稿` : '只有想法'}</code>
        {item.commentCount > 0 && <small className="dw-card-comments"><MessageSquare />{item.commentCount}</small>}
        {systemName && <span className="dw-card-framework"><span className="dw-fw-badge">{systemName}</span></span>}
      </div>
    </footer>
  </article>;
}
