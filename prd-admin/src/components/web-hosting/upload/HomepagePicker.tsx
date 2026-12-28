import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/design/Button';
import { SRCDOC_PREVIEW_SANDBOX } from '../previewHtml';
import type { HomepageSelection, ZipFileEntry } from './zipPages';
import { buildZipPagePreview, type PagePreview } from './zipPagePreview';

const FIRST_BATCH = 9;
const PAGE_WIDTH = 1280;
const PAGE_HEIGHT = 800;

/** 压缩包里有好几个网页、又看不出哪个是首页时，摆出来让作者认。 */
export function HomepagePicker({ pages, files, onPick, cancelLabel, onCancel }: {
  /** 第一个是建议 */
  pages: ZipFileEntry[];
  files: ZipFileEntry[];
  onPick: (selection: HomepageSelection) => void;
  cancelLabel: string;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState(pages[0].index);
  const [showAll, setShowAll] = useState(false);
  const name = useId();
  const visible = showAll ? pages : pages.slice(0, FIRST_BATCH);
  return (
    <div className="flex min-h-0 flex-col">
      <p className="text-[14px] text-token-secondary">别人打开链接，先看到这一页。</p>
      <div role="radiogroup" aria-label="选择首页" className="mt-3 grid min-h-0 grid-cols-2 gap-x-3 gap-y-4 overflow-y-auto p-0.5 sm:grid-cols-3" style={{ maxHeight: '56dvh', overscrollBehavior: 'contain' }}>
        {visible.map((page) => (
          <label key={page.index} className="group min-w-0 cursor-pointer">
            <input type="radio" name={name} className="peer sr-only" checked={selected === page.index} onChange={() => setSelected(page.index)} />
            <PageThumb page={page} files={files} selected={selected === page.index} suggested={page === pages[0]} />
          </label>
        ))}
      </div>
      {!showAll && pages.length > FIRST_BATCH && (
        <button type="button" className="mt-3 self-start text-[13px] text-token-secondary hover:underline" onClick={() => setShowAll(true)}>
          还有 {pages.length - FIRST_BATCH} 个网页
        </button>
      )}
      <div className="mt-5 flex items-center gap-2">
        <button type="button" className="mr-auto text-[13px] text-token-muted hover:underline" onClick={() => onPick({ entryFile: '' })}>都不是，打开文件目录</button>
        <Button variant="ghost" onClick={onCancel}>{cancelLabel}</Button>
        <Button variant="primary" onClick={() => onPick({ entryIndex: selected })}>用这一页</Button>
      </div>
    </div>
  );
}

function PageThumb({ page, files, selected, suggested }: { page: ZipFileEntry; files: ZipFileEntry[]; selected: boolean; suggested: boolean }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const [inView, setInView] = useState(false);
  const [scale, setScale] = useState(0.14);
  const [preview, setPreview] = useState<PagePreview | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setScale(box.clientWidth / PAGE_WIDTH || 0.14);
    if (typeof IntersectionObserver === 'undefined') { setInView(true); return; }
    // 只让看得见的几页跑起来，滚走就停，十几个网页同时播动画会拖慢选择
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!inView || preview) return;
    let alive = true;
    const fallback = { title: page.path, html: '' };
    void buildZipPagePreview(page, files).catch(() => fallback).then((next) => { if (alive) setPreview(next); });
    return () => { alive = false; };
  }, [files, inView, page, preview]);

  return (
    <>
      <span
        ref={boxRef}
        data-active={selected || undefined}
        className="site-thumb block w-full peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-[-2px]"
        style={{ aspectRatio: `${PAGE_WIDTH} / ${PAGE_HEIGHT}` }}
      >
        {preview?.html && inView && (
          <iframe
            title={`${page.path} 预览`}
            srcDoc={preview.html}
            sandbox={SRCDOC_PREVIEW_SANDBOX}
            tabIndex={-1}
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 origin-top-left border-0 bg-white"
            style={{ width: PAGE_WIDTH, height: PAGE_HEIGHT, transform: `scale(${scale})` }}
          />
        )}
        {preview && !preview.html && <span className="absolute inset-0 flex items-center justify-center px-3 text-center text-[12px] text-token-muted">这一页太大，没有预览</span>}
        {!preview && <span aria-hidden className="absolute inset-0 animate-pulse bg-token-nested" />}
      </span>
      <span className="mt-1.5 block truncate text-[13px] text-token-primary" title={preview?.title}>{preview?.title ?? page.path}</span>
      <span className="block truncate text-[12px] text-token-muted" title={page.path}>{page.path}{suggested ? ' · 像首页' : ''}</span>
    </>
  );
}
