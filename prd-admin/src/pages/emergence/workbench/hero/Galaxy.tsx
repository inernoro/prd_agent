import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowUpRight, RotateCw, Search, Telescope, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { listEmergenceTrees } from '@/services';
import type { EmergenceTreeSummary as Tree } from '@/services/contracts/emergence';
import type { LastStop } from '../HomeIdeas';
import { thoughtOf } from './OrbitHistory';
import { ease } from './growth';
import { paintCloud, moonTextures, skyOf, type World } from './starfield';
import { skyCamera } from './galaxyCamera';
import './galaxy.css';
import { topicsOf } from './topics';
import { atlasOf, orbitOf, type Member } from './constellations';
import { ClusterMark, OrbitLines, useClusterFlight, nebulae } from './ClusterSky';

type Props = {
  recent: Tree[]; stops: LastStop[]; exclude: string; still: boolean; busy: boolean;
  onPick: (tree: string, color: number) => void;
};

/** 近景仍然只要四条。拉远才分批读取，失败或中途离开时不把部分数据当成全部。 */
export async function readGalaxy(cancelled: () => boolean, progress: (rows: Tree[], total: number) => void) {
  const found = new Map<string, Tree>();
  for (let page = 1; !cancelled(); page++) {
    const result = await listEmergenceTrees(page, 100);
    if (cancelled()) return;
    if (!result.success) throw Error('history');
    const before = found.size;
    for (const item of result.data.items) found.set(item.id, item);
    const total = result.data.total;
    progress([...found.values()], total);
    if (found.size >= total) return;
    if (before === found.size || !result.data.items.length) throw Error('incomplete');
  }
}

// 位图只包含星尘，按工作台缓存一张。账号、记录和用户的文字都不在这里。
const clouds = new WeakMap<HTMLElement, { w: number; h: number; image: HTMLCanvasElement }>();
function backdrop(page: HTMLElement, sky: ReturnType<typeof skyOf>) {
  const cached = clouds.get(page);
  if (cached && cached.w === sky.w && cached.h === sky.h) return cached.image;
  const image = document.createElement('canvas');
  paintCloud(image, sky, page);
  clouds.set(page, { w: sky.w, h: sky.h, image });
  return image;
}

// 首页的鼠标滚轮是进出星系的快捷方式。普通像素流可能是两指拖动，
// 不按累计距离猜设备，只有明确的滚轮刻度或捏合 / 组合键才切换层级。
function zoomGesture(e: WheelEvent) {
  if (!e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return false;
  if (e.ctrlKey || e.metaKey) return true;
  if (e.deltaX || e.shiftKey) return false;
  if (e.deltaMode === 1) return true;
  const ticks = Math.abs((e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY ?? 0);
  // Chrome 可能把连续像素流也报成 120。只认常用整格，不能确认设备时保留原手势。
  const pixels = Math.abs(e.deltaY);
  return ticks > 0 && ticks % 120 === 0 && ticks !== 3 * pixels && (pixels % 100 === 0 || pixels % 120 === 0);
}

export function Galaxy(props: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [screen, setScreen] = useState<HTMLElement>();
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!screen && restoreFocus.current) {
      restoreFocus.current = false;
      trigger.current?.focus({ preventScroll: true });
    }
  }, [screen]);
  const [far, zoom] = useState(false);
  const intent = useRef(0);
  useEffect(() => {
    const page = trigger.current?.closest<HTMLElement>('.emw');
    if (!page || !window.requestIdleCallback) return;
    const id = window.requestIdleCallback(() => {
      backdrop(page, skyOf(page.clientWidth, page.clientHeight));
      nebulae(page);
      moonTextures(page);
    });
    return () => window.cancelIdleCallback(id);
  }, []);
  const show = useCallback(() => {
    const page = trigger.current?.closest<HTMLElement>('.emw');
    if (!page || props.busy) return;
    setScreen(page);
    zoom(true);
  }, [props.busy]);
  useEffect(() => {
    const page = trigger.current?.closest<HTMLElement>('.emw');
    if (!page || props.busy) return;
    let sum = 0, last = 0;
    const wheel = (e: WheelEvent) => {
      if (e.defaultPrevented || !zoomGesture(e)) return;
      const target = e.target;
      if (!(target instanceof Element) || target.closest('textarea,input,[contenteditable=true]')) return;
      if (!screen && (!target.closest('.emw-home') || target.closest('.emw-recent,.emw-compose,.emw-ideas'))) return;
      if (!screen && e.deltaY < 0) return;
      e.preventDefault();
      const now = performance.now();
      if (now - last > 160 || sum * e.deltaY < 0) sum = 0;
      last = now;
      sum += e.deltaY * (e.deltaMode === 1 ? 23 : e.deltaMode === 2 ? 180 : 1);
      if (Math.abs(sum) < (e.ctrlKey || e.metaKey ? 4 : 24) || now - intent.current < 130) return;
      if (sum > 0 && !far) { intent.current = now; show(); }
      if (sum < 0 && far) { intent.current = now; zoom(false); }
    };
    page.addEventListener('wheel', wheel, { passive: false });
    return () => page.removeEventListener('wheel', wheel);
  }, [props.busy, screen, far, show]);
  return <>
    <Button ref={trigger} variant="ghost" size="sm" data-testid="galaxy-open" disabled={props.busy} title="在星球上向下滚动鼠标滚轮，或在触控板上捏合" onClick={show}>
      <Telescope size={16} aria-hidden />我的星系
    </Button>
    {screen && createPortal(<StarMap {...props} page={screen} far={far} close={() => zoom(false)} done={() => {
      restoreFocus.current = true;
      setScreen(undefined);
    }} />, screen)}
  </>;
}

function StarMap({ page, recent, stops, exclude, still, busy, onPick, far, close, done }: Props & {
  page: HTMLElement; far: boolean; close: () => void; done: () => void;
}) {
  const root = useRef<HTMLElement>(null), field = useRef<HTMLDivElement>(null), dust = useRef<HTMLCanvasElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, search] = useState(''), [picked, pick] = useState<string>();
  const [data, setData] = useState<{ rows: Tree[]; total?: number; loaded?: number; error?: boolean }>({ rows: recent });
  const [retry, reread] = useState(0);
  const [sky, resize] = useState(() => skyOf(page.clientWidth, page.clientHeight));
  const progress = useRef(0);
  const onEnd = useRef(done);
  onEnd.current = done;
  const rows = data.rows, pending = data.total === undefined || rows.length < data.total;
  const topics = useMemo(() => pending || data.error ? [] : topicsOf(rows), [rows, pending, data.error]);
  const { worlds, clusters, byStar } = useMemo(() => atlasOf(sky, rows, topics), [sky, rows, topics]);
  const [topic, focus] = useState<string>(), [inward, fly] = useState(false);
  const active = clusters.find(c => c.label === topic);
  const orbit = useMemo(() => active && orbitOf(sky, active, worlds), [active, sky, worlds]);
  useClusterFlight(field, sky, worlds, active, orbit, inward, still, () => {
    focus(undefined);
    const label = [...field.current!.querySelectorAll<HTMLButtonElement>('.emw-cluster')].find(n => n.dataset.name === topic);
    requestAnimationFrame(() => label?.focus({ preventScroll: true }));
  });
  const back = useCallback(() => {
    pick(undefined);
    search('');
    fly(false);
  }, []);
  useEffect(() => {
    if (!active) return;
    const el = root.current!;
    const wheel = (e: WheelEvent) => {
      if (busy || e.defaultPrevented || !zoomGesture(e) || e.target === input.current) return;
      e.preventDefault();
      if (e.deltaY > 0) back();
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [active, back, busy]);
  const targets = useMemo(() => new Map(stops.map(s => [s.tree, s])), [stops]);
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => rows.map((item, i) => (!orbit || orbit.planets.has(i)) && (!needle ||
    [item.title, thoughtOf(item), item.origin, ...item.heads ?? []].some(x => x?.toLowerCase().includes(needle))) ? i : -1)
    .filter(i => i !== -1), [rows, needle, orbit]);
  const matched = useMemo(() => new Set(matches), [matches]);
  const index = picked ? rows.findIndex((r, i) => r.id === picked && matched.has(i)) : -1;
  const chosen = index >= 0 ? index : needle ? matches[0] : -1;
  const item = rows[chosen], body = orbit?.planets.get(chosen) ?? worlds[chosen], stop = item && targets.get(item.id);
  const last = useMemo(() => {
    const ids = new Set(rows.map(row => row.id));
    return stops.find(s => ids.has(s.tree));
  }, [rows, stops]);
  const resume = last && rows.find(r => r.id === last.tree);
  const enter = (i: number) => { if (!busy && far && rows[i] && !root.current?.hasAttribute('data-flying')) onPick(rows[i].id, worlds[i].color); };

  useEffect(() => {
    let gone = false, partial = recent;
    void readGalaxy(() => gone, (all, total) => {
      partial = all.filter(t => t.id !== exclude);
      // 只在齐全后排一次版，避免第 101 颗星改变前 100 颗的位置。
      setData({ rows: all.length >= total ? partial : recent, total: total - (all.length - partial.length), loaded: partial.length });
    }).catch(() => { if (!gone) setData(old => ({ ...old, rows: partial, error: true })); });
    return () => { gone = true; };
  }, [retry, exclude, recent]);

  useLayoutEffect(() => {
    const home = page.querySelector<HTMLElement>('.emw-home')!;
    const top = page.querySelector<HTMLElement>('.emw-top');
    page.dataset.galaxy = '';
    home.inert = true;
    if (top) top.inert = true;
    root.current?.focus({ preventScroll: true });
    const observer = typeof ResizeObserver !== 'undefined' && new ResizeObserver(() => {
      resize(s => s.w === page.clientWidth && s.h === page.clientHeight ? s : skyOf(page.clientWidth, page.clientHeight));
    });
    if (observer) observer.observe(page);
    return () => {
      if (observer) observer.disconnect();
      delete page.dataset.galaxy;
      home.inert = false;
      if (top) top.inert = false;
      home.style.removeProperty('opacity');
      top?.style.removeProperty('opacity');
    };
  }, [page]);

  useLayoutEffect(() => {
    const canvas = dust.current!, image = backdrop(page, sky);
    if (canvas.width === image.width && canvas.height === image.height && canvas.dataset.baked) return;
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d')?.drawImage(image, 0, 0);
    canvas.dataset.baked = 'yes';
  }, [page, sky]);

  useLayoutEffect(() => {
    const plane = field.current!, stage = root.current!, cam = skyCamera(page, plane, sky);
    const base = page.getBoundingClientRect();
    const style = getComputedStyle(page);
    const x = parseFloat(style.getPropertyValue('--cx')), y = parseFloat(style.getPropertyValue('--cy')) + (parseFloat(style.getPropertyValue('--slide')) || 0);
    const scale = Math.max(1 / .85, parseFloat(style.getPropertyValue('--cr')) / sky.core);
    const sources = [...page.querySelectorAll<HTMLElement>('.emw-moon-stop')];
    const home = page.querySelector<HTMLElement>('.emw-home')!;
    const top = page.querySelector<HTMLElement>('.emw-top');
    const head = stage.querySelector('header')!, foot = stage.querySelector('footer')!;
    const wasVisible = stage.hasAttribute('data-ready');
    const near = [...plane.querySelectorAll<HTMLElement>('[data-inner]')].map(star => {
      const moon = sources.find(m => m.dataset.tree === star.dataset.tree)?.querySelector<HTMLElement>('.emw-moon');
      if (!moon || getComputedStyle(moon).visibility === 'hidden') return;
      const b = moon.getBoundingClientRect();
      return { star, dx: (b.left + b.width / 2 - base.left - x) / scale + sky.x - parseFloat(star.style.left),
        dy: (b.top + b.height / 2 - base.top - y) / scale + sky.y - parseFloat(star.style.top),
        size: moon.offsetWidth / scale / parseFloat(star.style.getPropertyValue('--diameter')) };
    });
    const from = progress.current, start = performance.now(), end = far ? 1 : 0;
    const duration = still ? 0 : (far ? 1150 : 920) * Math.abs(end - from);
    let raf = 0, previous = start, elapsed = 0;
    const step = (now: number) => {
      // 首次上传星尘纹理时吃掉一帧，也不要在下一帧一下跨过半片星系。
      elapsed += Math.min(40, Math.max(0, now - previous));
      previous = now;
      const f = duration ? ease(0, duration, elapsed) : 1;
      const t = progress.current = from + (end - from) * f;
      cam.pull(t);
      home.style.opacity = String(1 - ease(0, .51, t));
      if (top) top.style.opacity = home.style.opacity;
      head.style.opacity = foot.style.opacity = String(ease(.47, .51, t));
      for (const entry of near) {
        if (!entry) continue;
        const { star, dx, dy, size } = entry;
        star.style.transform = 'translate(' + (dx * (1 - t)) + 'px,' + (dy * (1 - t)) + 'px) scale(' + (size + (1 - size) * t) + ')';
      }
      stage.toggleAttribute('data-ready', t === 1 && far);
      if (t === 1) { head.style.removeProperty('opacity'); foot.style.removeProperty('opacity'); }
      if (f < 1) raf = requestAnimationFrame(step);
      else if (!far) onEnd.current();
    };
    if (wasVisible && !far) pick(undefined);
    step(start);
    return () => { cancelAnimationFrame(raf); cam.release(); };
  }, [page, far, still, sky, worlds]);

  const reset = () => { search(''); pick(undefined); };
  const sharedPath = active && active.members.every(i => rows[i].heads?.some(h => h.trim() === active.label));
  const canResume = active?.members.some(i => targets.has(rows[i].id));
  const textures = useMemo(() => moonTextures(page), [page]);
  const bodies = worlds.map((p, i) => {
    const row = rows[i], found = matched.has(i), group = byStar.get(i), member = orbit?.planets.get(i);
    const grouped = !!group && !member;
    const distant = !member && i >= 4 && (grouped || ((i % 7 !== 0 || p.size < 11) && p.size < 24));
    return <button key={row.id} type="button" disabled={!found || (grouped && !needle)} className="emw-galaxy-star" style={position(p, member)}
      data-tree={row.id} data-inner={i < 4 || undefined} data-testid="galaxy-tree" data-pin={!grouped && last?.tree === row.id || undefined}
      data-member={!!member || undefined} data-grouped={grouped || undefined}
      data-distant={distant || undefined}
      data-glow={chosen === i || undefined} data-match={needle && found || undefined}
      aria-label={thoughtOf(row)} onPointerEnter={e => { if (e.pointerType !== 'touch') pick(row.id); }}
      onPointerLeave={e => { if (e.pointerType !== 'touch') pick(undefined); }}
      onFocus={e => { if (e.currentTarget.matches(':focus-visible')) pick(row.id); }}
      onBlur={() => pick(undefined)} onClick={() => enter(i)}>
      <span className="emw-moon" aria-hidden data-color={p.color}>
        <img alt="" draggable={false} src={textures.get((distant ? '--point-' : '--surface-') + p.color)} />
      </span>
      {member && member.width > 72 && <span className="emw-orbit-caption" style={{ width: member.width }}>{thoughtOf(row)}</span>}
    </button>;
  });
  return <section className="emw-galaxy" tabIndex={-1} aria-label="我的星系" ref={root} data-testid="galaxy"
    data-in={active?.label} data-query={!!needle || undefined}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || busy) return;
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); if (query) reset(); else if (active) back(); else close(); }
      if (e.key === 'Enter' && item && (e.target === input.current || e.target === root.current)) { e.preventDefault(); enter(chosen); }
      if (['ArrowDown','ArrowUp'].includes(e.key) && matches.length) {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        if (!active && !needle && clusters.length) {
          const options = [...field.current!.querySelectorAll<HTMLButtonElement>('.emw-galaxy-star:enabled,.emw-cluster:enabled')];
          const pos = options.indexOf(e.target as HTMLButtonElement);
          options[(Math.max(step < 0 ? 0 : -1, pos) + step + options.length) % options.length]?.focus({ preventScroll: true });
          return;
        }
        const next = matches[(Math.max(step < 0 ? 0 : -1, matches.indexOf(chosen)) + step + matches.length) % matches.length];
        if (e.target instanceof HTMLElement && e.target.matches('.emw-galaxy-star')) {
          field.current?.querySelectorAll<HTMLButtonElement>('.emw-galaxy-star')[next]?.focus({ preventScroll: true });
        }
        pick(rows[next].id);
      }
    }}>
    <header>
      <Button variant="ghost" size="sm" onClick={active ? back : close} data-testid="galaxy-back"><ArrowLeft size={17} />{active ? '我的星系' : '涌现首页'}</Button>
      <span>{active ? sharedPath ? '共同方向' : '星团' : '我的星系'} <b data-testid="galaxy-count">{active ? active.label : rows.length}</b>
        {!active && !!clusters.length && <em>{clusters.length} 个星团</em>}</span>
      <label><Search size={16} /><input ref={input} aria-label="找一个想法" placeholder={active ? '在星团内查找' : '找一个想法'} value={query}
        onChange={e => { search(e.target.value); pick(undefined); }} />
        {query && <button aria-label="清空搜索" onClick={() => { reset(); input.current?.focus(); }}><X size={15} /></button>}</label>
    </header>
    <div className="emw-galaxy-space" ref={field}>
      {bodies.slice(0, 4)}
      <div className="emw-outer-stars">
        <canvas ref={dust} aria-hidden="true" />
        {clusters.map(c => <ClusterMark key={c.label} cluster={c} found={needle ? c.members.filter(i => matched.has(i)).length : c.members.length}
          paused={!!active || busy} last={c.members.some(i => last?.tree === rows[i].id)}
          open={() => {
            pick(undefined);
            root.current?.focus({ preventScroll: true });
            focus(c.label);
            fly(true);
          }} />)}
        {active && orbit && <OrbitLines sky={sky} topic={active} orbit={orbit} />}
        {bodies.slice(4)}
      </div>
    </div>
    {item && <div className="emw-star-tag" role="tooltip" data-testid="galaxy-thought"
      style={{ left: Math.max(14, Math.min(sky.w - 326, body.x - 156)), ...(body.y < sky.y ? { top: body.y + body.size / 2 + 14 } : { bottom: sky.h - body.y + body.size / 2 + 14 }) }}>
      <strong>{thoughtOf(item)}</strong>
      <small>{new Date(item.updatedAt).toLocaleDateString('zh-CN')}<span>{!item.directions ? '继续讨论' : stop ? '回到第 ' + stop.depth + ' 层' : '展开 ' + item.directions + ' 个方向'}<ArrowUpRight size={14} /></span></small>
    </div>}
    <footer aria-live="polite">
      {data.error ? <Button variant="ghost" onClick={() => { setData(d => ({ ...d, error: false })); reread(v => v + 1); }}>
        <RotateCw size={14} />历史没有读全，重新读取</Button>
        : pending ? data.loaded ? '已读取 ' + data.loaded + ' / ' + data.total : '正在读取更多想法…'
        : needle ? matches.length ? matches.length + ' 个相关想法' : '没找到，换个词试试'
        : active ? canResume ? '点一颗星，回到上次探索的位置' : '点一颗星，展开它的涌现树'
        : resume && last ? <button type="button" data-testid="galaxy-resume"
          onPointerEnter={() => pick(resume.id)} onPointerLeave={() => pick(undefined)}
          onFocus={() => pick(resume.id)} onBlur={() => pick(undefined)}
          onClick={() => enter(rows.indexOf(resume))}><span>接着上次</span><b>{thoughtOf(resume)}</b><span>第 {last.depth} 层</span><ArrowUpRight size={15} /></button>
        : clusters.length ? '点开星团，看看有哪些相似的想法'
        : rows.length ? '点一颗星，继续涌现' : '还没有可打开的想法'}
    </footer>
  </section>;
}

function position(p: World, member?: Member): CSSProperties {
  const { hit, size } = member ?? p;
  return { left: p.x, top: p.y, width: hit, margin: -hit / 2, '--diameter': size + 'px' } as CSSProperties;
}
