import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Maximize2, MoveHorizontal } from 'lucide-react';
import type { PdfMedia } from './types';

/* PDF 教材：嵌在正文栏里的阅读器，逐页图连续排列，打开时停在上次读到的页或本课第一页；可下载原文件。 */
export function PdfLesson({ pdf, onPage }: { pdf: PdfMedia; onPage: (page: number) => void }) {
  const total = pdf.pages.length;
  const [lo, hi] = pdf.lessonRange;
  const [page, setPage] = useState(pdf.lastPage ?? lo);
  const [fit, setFit] = useState<'width' | 'page'>('width');
  const box = useRef<HTMLDivElement>(null);
  const jumping = useRef(false);
  const savedPage = useRef(page);
  const inLesson = (p: number) => p >= lo && p <= hi;

  const goTo = (p: number, smooth = true) => {
    const n = Math.min(total, Math.max(1, p));
    const el = box.current?.querySelector<HTMLElement>(`[data-page="${n}"]`);
    if (!el || !box.current) return;
    jumping.current = true;
    box.current.scrollTo({ top: el.offsetTop - 24, behavior: smooth ? 'smooth' : 'auto' });
    setPage(n);
    window.setTimeout(() => { jumping.current = false; }, smooth ? 500 : 0);
  };
  useEffect(() => { requestAnimationFrame(() => goTo(pdf.lastPage ?? lo, false)); }, [pdf.url, fit]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = box.current; if (!el) return;
    const onScroll = () => {
      if (jumping.current) return;
      const mid = el.scrollTop + el.clientHeight / 3; let cur = 1;
      el.querySelectorAll<HTMLElement>('[data-page]').forEach(x => { if (x.offsetTop <= mid) cur = Number(x.dataset.page); });
      setPage(cur);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => {
    if (page === savedPage.current) return;
    const t = window.setTimeout(() => { savedPage.current = page; onPage(page); }, 800);
    return () => window.clearTimeout(t);
  }, [page, onPage]);

  return (
    <div className="lc-block" data-lc-ready="pdf">
      <div className="lc-block-head flex-wrap" style={{ paddingLeft: 8, paddingRight: 8 }}>
        <button type="button" className="lc-tool" aria-label="上一页" disabled={page <= 1} onClick={() => goTo(page - 1)}><ChevronLeft size={16} /></button>
        <span className="t-s lc-num" style={{ color: 'var(--ink)' }} data-lc="pdf-page">第 {page} / {total} 页</span>
        <button type="button" className="lc-tool" aria-label="下一页" disabled={page >= total} onClick={() => goTo(page + 1)}><ChevronRight size={16} /></button>
        <span className="t-s">{inLesson(page) ? '本课内容' : `本课在第 ${lo}–${hi} 页`}</span>
        {!inLesson(page) && <button type="button" className="lc-tool" style={{ color: 'var(--ink)' }} onClick={() => goTo(lo)}>回到本课</button>}
        <span className="flex-1" />
        <button type="button" className="lc-tool" aria-pressed={fit === 'width'} onClick={() => setFit('width')}><MoveHorizontal size={14} />适合宽度</button>
        <button type="button" className="lc-tool" aria-pressed={fit === 'page'} onClick={() => setFit('page')}><Maximize2 size={14} />整页</button>
        <a className="lc-tool" href={pdf.url} download={`${pdf.title}.pdf`} data-lc="pdf-download"><Download size={14} />下载 {pdf.sizeLabel}</a>
      </div>
      <div ref={box} className="lc-scroll lc-pdf-viewer" data-lc="pdf-pages" style={{ position: 'relative' }}>
        <div className="lc-paper-stack" style={fit === 'page' ? { height: '100%' } : { minHeight: '100%' }}>
          {pdf.pages.map((p, i) => (
            <div key={p.imageUrl} data-page={i + 1} className="lc-page" style={fit === 'page' ? { height: '100%', width: 'auto', maxWidth: '100%' } : undefined}>
              <img src={p.imageUrl} alt={`第 ${i + 1} 页：${p.title}`} loading="lazy" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
