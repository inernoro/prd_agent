// 作品展示：把一个项目临时区里的作品按系统和模块整理好，给老板、评审或客户看。
// 只读、绑定项目、每份作品和每一稿都有固定链接；不带编辑控件，不混进对话记录。
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Link2, Maximize, MessageSquare, Monitor, NotebookPen, Smartphone } from 'lucide-react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { MotionLink } from '@/components/layout/RouteMotion';
import { apiUrl } from '@/lib/api';
import { copyTextToClipboard } from '@/lib/clipboard';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import type { DesignScratchItem, DesignScratchList, DesignScratchSummary } from '../../../../src/shared/design-scratch';
import { designPath } from './design-ui';
import './design-scratch-present.css';

const devices = { desktop: { width: 1280, height: 800, name: '桌面' }, phone: { width: 390, height: 844, name: '手机' } } as const;
type Device = keyof typeof devices;
const time = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'numeric', day: 'numeric' }).format(new Date(value));

type Group = { key: string; system?: string; module?: string; items: DesignScratchSummary[] };

/** 链接点名的作品或稿件不在展示里时，写明现在放的是哪一份：发给老板的链接不能悄悄变成别的作品 */
export function presentFallbackNotice(input: {
  itemId?: string; versionNumber?: number;
  shown?: { id: string; title: string };
  versions?: ReadonlyArray<{ number: number }>;
}): string | undefined {
  const { itemId, versionNumber, shown, versions } = input;
  if (!shown) return undefined;
  if (itemId && itemId !== shown.id) {
    return `链接里的作品 ${itemId} 已收起、不存在，或还没有稿件，不在展示里。现在放的是「${shown.title}」。`;
  }
  const latest = versions?.at(-1);
  if (versionNumber !== undefined && versions?.length && latest && !versions.some(row => row.number === versionNumber)) {
    return `「${shown.title}」没有第 ${versionNumber} 稿，现在放的是最新的第 ${latest.number} 稿。`;
  }
  return undefined;
}
/** 按项目登记的系统和模块分组；没归属的放最后。展示页只放已经有稿件、没收起的作品 */
export function groupScratchWorks(list: DesignScratchList | undefined): Group[] {
  if (!list) return [];
  const works = list.items.filter(item => item.status === 'open' && item.versions.length > 0);
  const groups: Group[] = [];
  for (const system of list.systems) {
    for (const module of system.modules) {
      const items = works.filter(item => item.scope?.systemId === system.id && item.scope.moduleId === module.id);
      if (items.length) groups.push({ key: `${system.id}/${module.id}`, system: system.name, module: module.name, items });
    }
  }
  const placed = new Set(groups.flatMap(group => group.items.map(item => item.id)));
  const rest = works.filter(item => !placed.has(item.id));
  if (rest.length) groups.push({ key: 'unscoped', items: rest });
  return groups;
}

export function DesignScratchPresent({ project, projectName, itemId, versionNumber, device, onChange }: {
  project: string; projectName: string; itemId?: string; versionNumber?: number; device: Device;
  onChange: (fields: Record<string, string>) => void;
}) {
  const base = `${designPath(project)}/scratch`;
  const list = usePlanningRead<DesignScratchList>(base, 0);
  const groups = useMemo(() => groupScratchWorks(list.data), [list.data]);
  const works = groups.flatMap(group => group.items);
  const selected = works.find(item => item.id === itemId) ?? works[0];
  const detail = usePlanningRead<DesignScratchItem>(selected ? `${base}/${encodeURIComponent(selected.id)}` : null, 0);
  const item = detail.data?.id === selected?.id ? detail.data : undefined;
  const current = item?.versions.find(row => row.number === versionNumber) ?? item?.versions.at(-1);
  const notice = presentFallbackNotice({ itemId, versionNumber, shown: selected, versions: item?.versions });
  const stage = useRef<HTMLDivElement>(null);
  const [discussion, setDiscussion] = useState(false);
  const [copied, setCopied] = useState(false);
  const theme = typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';

  const go = (offset: number) => {
    if (!item || !current) return;
    const index = item.versions.findIndex(row => row.number === current.number) + offset;
    const next = item.versions[index];
    if (next) onChange({ item: item.id, v: String(next.number) });
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest('input, textarea, select')) return;
      if (event.key === 'ArrowLeft') go(-1);
      if (event.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const shareLink = () => {
    const url = new URL(window.location.href);
    url.search = new URLSearchParams({ project, view: 'present', ...(item ? { item: item.id } : {}), ...(current ? { v: String(current.number) } : {}),
      ...(device === 'phone' ? { device } : {}) }).toString();
    void copyTextToClipboard(url.href).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1600); });
  };

  return <div className="dsp" data-testid="design-present" ref={stage}>
    <header className="dsp-bar">
      <div className="dsp-brand">
        <strong>{projectName}</strong><span>作品展示</span>
      </div>
      <div className="dsp-actions">
        <div className="dsp-seg" role="group" aria-label="设备">
          {(Object.keys(devices) as Device[]).map(value => <button key={value} type="button" aria-pressed={device === value}
            onClick={() => onChange({ device: value === 'desktop' ? '' : value })}>{value === 'desktop' ? <Monitor /> : <Smartphone />}{devices[value].name}</button>)}
        </div>
        <button type="button" className="ep-button" onClick={shareLink}><Link2 />{copied ? '已复制' : '复制展示链接'}</button>
        <button type="button" className="ep-button" onClick={() => void stage.current?.requestFullscreen?.().catch(() => undefined)}><Maximize />全屏</button>
        <MotionLink className="ep-button" to={`/design?${new URLSearchParams({ project, view: 'scratch', ...(item ? { item: item.id } : {}) })}`}><NotebookPen />临时区</MotionLink>
      </div>
    </header>
    {list.error ? <p role="alert" className="dsp-empty">{list.error}</p>
      : list.loading && !list.data ? <ContentLoading label="正在整理作品" variant="table" />
      : !works.length ? <p className="dsp-empty">这个项目还没有可展示的作品。出稿人在「临时区」上传方向稿后，作品会按系统和模块出现在这里；只写了想法、还没有稿件的不在这里展示。</p>
      : <div className="dsp-body">
        <nav className="dsp-index" aria-label="作品目录">
          <select className="dsp-index-select" aria-label="选择作品" value={selected?.id} onChange={event => onChange({ item: event.target.value, v: '' })}>
            {groups.map(group => <optgroup key={group.key} label={group.system ? `${group.system} · ${group.module}` : '未归入模块'}>
              {group.items.map(work => <option key={work.id} value={work.id}>{work.title}</option>)}</optgroup>)}
          </select>
          {groups.map(group => <section key={group.key} className="dsp-group">
            <h2>{group.system ? <>{group.system}<span> / </span>{group.module}</> : '未归入模块'}</h2>
            {group.items.map(work => <button key={work.id} type="button" className="dsp-work" aria-current={work.id === selected?.id || undefined}
              onClick={() => onChange({ item: work.id, v: '' })}>
              <strong>{work.title}</strong>
              <small>{work.versions.length} 稿 · {time(work.updatedAt)}{work.promoted ? ` · 已转为 V${work.promoted.version}` : ''}</small>
            </button>)}
          </section>)}
        </nav>
        <main className="dsp-main">
          {notice && <p role="status" className="dsp-notice" data-testid="design-present-fallback">{notice}</p>}
          {!item ? <ContentLoading label="正在打开作品" variant="table" /> : <>
            <div className="dsp-head">
              <div>
                <h1>{item.title}</h1>
                <p>
                  {item.promoted ? <span className="dsp-chip" data-kind="formal">已转为正式稿件 {item.promoted.designId} V{item.promoted.version}</span>
                    : <span className="dsp-chip" data-kind="draft">非正式 · 方向稿</span>}
                  <span>{item.author.label}</span><span>更新于 {time(item.updatedAt)}</span>
                </p>
              </div>
              <div className="dsp-versions" role="tablist" aria-label="稿件">
                <button type="button" className="dsp-step" aria-label="上一稿" disabled={!current || current.number === item.versions[0]?.number} onClick={() => go(-1)}><ChevronLeft /></button>
                {item.versions.map(version => <button key={version.number} type="button" role="tab" aria-selected={version.number === current?.number}
                  onClick={() => onChange({ item: item.id, v: String(version.number) })}>第 {version.number} 稿{version.label ? ` · ${version.label}` : ''}</button>)}
                <button type="button" className="dsp-step" aria-label="下一稿" disabled={!current || current.number === item.versions.at(-1)?.number} onClick={() => go(1)}><ChevronRight /></button>
                <button type="button" className="ep-button" aria-pressed={discussion} onClick={() => setDiscussion(value => !value)}><MessageSquare />讨论 {item.comments.length}</button>
              </div>
            </div>
            <div className="dsp-content" data-side={discussion || undefined}>
              <PresentStage key={`${item.id}/${current?.number}/${device}`} src={current ? apiUrl(`${base}/${encodeURIComponent(item.id)}/versions/${current.number}?theme=${theme}`) : undefined}
                device={device} title={`${item.title} · 第 ${current?.number} 稿`} />
              {discussion && <aside className="dsp-side" aria-label="讨论">
                {item.comments.length ? <ol>{item.comments.map(row => <li key={row.id}><p>{row.body}</p>
                  <small>{row.by.label} · {time(row.at)}{row.versionNumber ? ` · 第 ${row.versionNumber} 稿` : ''}</small></li>)}</ol>
                  : <p className="dsp-muted">还没有讨论。</p>}
              </aside>}
            </div>
            {(item.notes || current?.note) && <section className="dsp-notes" aria-label="设计说明">
              {current?.note && <p><strong>这一稿：</strong>{current.note}</p>}
              {item.notes && <p className="dsp-notes-body">{item.notes}</p>}
            </section>}
          </>}
        </main>
      </div>}
  </div>;
}

/** 按设备逻辑宽度渲染原型，再整体缩放到舞台里：桌面稿不挤成手机布局，手机稿居中带外框 */
function PresentStage({ src, device, title }: { src?: string; device: Device; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const logical = devices[device];
  /* 舞台够高（桌面）时手机稿整机放进舞台；窄屏上按宽度放大，舞台跟着变高，免得缩成一张邮票 */
  const fitHeight = device === 'phone' && size && size.height >= 560;
  const scale = size ? Math.min(1, size.width / logical.width, fitHeight ? size.height / logical.height : Infinity) : 0;
  const height = device === 'phone' ? logical.height : size ? size.height / (scale || 1) : logical.height;
  return <div className="dsp-stage" data-device={device} ref={box}>
    {!src ? <p className="dsp-muted">这份作品还没有上传稿件。</p>
      : scale > 0 && <div className="dsp-frame" style={{ width: `${logical.width * scale}px`, height: `${height * scale}px` }}>
        <iframe title={title} src={src} sandbox="allow-scripts" referrerPolicy="no-referrer"
          style={{ width: `${logical.width}px`, height: `${height}px`, transform: `scale(${scale})` }} />
      </div>}
  </div>;
}
