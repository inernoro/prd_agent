/* 持续优化 · 项目性能的共用小件：状态符号、变化标记、证据等级、面板头、数字滚动。 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { levelLabel, type Status } from './board-model';

export function Gly({ s }: { s: Status | 'info' }) {
  return <i className="pf-gl" data-s={s} aria-hidden="true" />;
}

const Up = () => <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 1 9 7H1z" fill="currentColor" /></svg>;
const Down = () => <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 9 1 3h8z" fill="currentColor" /></svg>;

/** 变化标记：耗时类（lowerIsGood）变小为好，比率类变大为好。 */
export function Delta({ d, lowerIsGood, format }: { d?: number | null; lowerIsGood: boolean; format?: (d: number) => string }) {
  if (d == null || !Number.isFinite(d)) return null;
  const good = Math.abs(d) < 0.005 ? undefined : lowerIsGood ? d < 0 : d > 0;
  const text = format ? format(d) : d >= 2 ? `×${(1 + d).toFixed(1)}` : `${d > 0 ? '+' : '−'}${Math.abs(d * 100).toFixed(Math.abs(d) < 0.1 ? 1 : 0)}%`;
  return <span className="pv-delta" data-good={good === undefined ? undefined : String(good)}>{good === undefined ? null : d > 0 ? <Up /> : <Down />}{text}</span>;
}
export const pp = (d: number) => Math.round(d * 100) === 0 ? '持平' : `${d > 0 ? '+' : '−'}${Math.abs(Math.round(d * 100))} pp`;

export function Lv({ lv, extra }: { lv: number; extra?: string }) {
  return <span className="pv-lv" data-lv={lv}>{levelLabel(lv)}{extra ? ` · ${extra}` : ''}</span>;
}

export function Head({ title, cc, children }: { title: ReactNode; cc?: ReactNode; children?: ReactNode }) {
  return <div className="pf-ph"><h2>{title}</h2>{cc != null && <span className="cc">{cc}</span>}<span className="sp" />{children}</div>;
}

/** 数字从 from 滚到 to（约 0.7 s），让「变了什么」看得见；系统减少动效时直接显示终值。 */
export function Count({ to, from = 0, dec = 0, className }: { to: number; from?: number; dec?: number; className?: string }) {
  const [v, setV] = useState(from);
  const raf = useRef(0);
  useEffect(() => {
    if (typeof window === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setV(to); return; }
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 700), e = 1 - Math.pow(1 - k, 3);
      setV(from + (to - from) * e);
      if (k < 1) raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [to, from]);
  return <span className={className}>{v.toFixed(dec)}</span>;
}

export const IcoGo = () => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>;
export const IcoBack = () => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>;
export const IcoWarn = () => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" /></svg>;

/** 读取元素宽度，供按宽度排布的 SVG 图使用。 */
export function useWidth<T extends HTMLElement>(fallback = 900) {
  const ref = useRef<T>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setW(Math.max(320, Math.round(el.clientWidth || fallback)));
    read();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [fallback]);
  return [ref, w] as const;
}
