/**
 * 原文浮层：完整原始输出，含每一次终端重画。给排障、复制和交给智能体用。
 * 默认隐藏重画行（只是收起，不是删除）；筛选和搜索只影响显示，复制的是当前筛选后的全文。
 */
import { useMemo, useState } from 'react';
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { calmOpen, SHEET } from '@/pages/release-hub/dialogKit';
import { markSuperseded, plainLine, toneOf } from '@/lib/releaseLogFold';
import type { ReleaseLogEntry } from './types';
import { clock as formatClock } from '@/pages/release-hub/hubModel';

type Filter = 'all' | 'key' | 'error';
const KEY = /\[拦住\]|\[告警\]|evidence written|=blocked\b|\bERROR\b|exit=\d+|失败/i;

/** compose 用一串空格把用时、大小对齐到右边：拆成正文和靠右的一列，窄屏上不留大片空白。复制仍用原文 */
const PADDED_COLUMN = /^(.*\S)\s{3,}(\S+)\s*$/;
function RawText({ text, className }: { text: string; className: string }): JSX.Element {
  const column = text.includes('\n') ? null : text.match(PADDED_COLUMN);
  return (
    <span className={`flex min-w-0 flex-1 gap-3 ${className}`}>
      <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{column ? column[1] : text}</span>
      {column ? <span className="ml-auto shrink-0">{column[2]}</span> : null}
    </span>
  );
}

export function ReleaseRawLog({ title, subtitle, logs, complete = true, loading = false, onClose }: {
  title: string;
  subtitle?: string;
  logs: ReadonlyArray<ReleaseLogEntry>;
  /** false = 归档里只剩摘要或被上限截过，如实提示 */
  complete?: boolean;
  loading?: boolean;
  onClose: () => void;
}): JSX.Element {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [showRedraws, setShowRedraws] = useState(false);
  const [copied, setCopied] = useState('');

  /* 被后面的终端重画盖掉的行（与执行过程面板同一套还原规则）；没被盖掉的就是终端最后一屏 */
  const rows = useMemo(() => {
    const superseded = markSuperseded(logs);
    return logs.map((log, index) => {
      const text = plainLine(log.message);
      return { log, text, redraw: superseded[index], key: log.level !== 'info' || KEY.test(text) };
    });
  }, [logs]);
  const redrawCount = rows.filter((r) => r.redraw).length;
  const q = query.trim().toLowerCase();
  const visible = rows.filter((r) => (showRedraws || !r.redraw || r.key)
    && (filter === 'all' || (filter === 'key' ? r.key : r.log.level === 'error'))
    && (!q || r.text.toLowerCase().includes(q)));

  const copy = async (): Promise<void> => {
    const text = visible.map((r) => `${formatClock(r.log.at)} ${r.text}`).join('\n');
    try { await navigator.clipboard.writeText(text); setCopied(`已复制 ${visible.length} 行`); }
    catch { setCopied('浏览器不允许复制，请手动选择'); }
    window.setTimeout(() => setCopied(''), 2400);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-5xl`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(86dvh, 52rem), 1px)' }}>
        <div className="flex shrink-0 flex-col gap-2 border-b border-[hsl(var(--hairline))] py-4 pl-5 pr-14" data-raw-ready={loading ? undefined : rows.length}>
          <div className="min-w-0">
            <DialogTitle className="break-words text-lg font-semibold leading-6">{title}</DialogTitle>
            <p className="mt-0.5 truncate text-[0.7188rem] text-muted-foreground">
              {subtitle ? `${subtitle} · ` : ''}原文 {rows.length} 行{redrawCount ? `，其中 ${redrawCount} 行是终端重画` : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div role="radiogroup" aria-label="筛选" className="flex gap-0.5 rounded-md border border-[hsl(var(--hairline))] p-0.5">
              {([['all', '全部'], ['key', '关键行'], ['error', '只看错误']] as Array<[Filter, string]>).map(([key, label]) => (
                <button key={key} type="button" role="radio" data-filter={key} aria-checked={filter === key} onClick={() => setFilter(key)}
                  className={`min-h-7 rounded-[0.3rem] px-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 ${filter === key ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>
              ))}
            </div>
            <label className="flex min-h-8 items-center gap-1.5 text-muted-foreground">
              <input type="checkbox" checked={showRedraws} onChange={(e) => setShowRedraws(e.target.checked)} disabled={redrawCount === 0} />
              显示重画行{redrawCount ? `（${redrawCount}）` : ''}
            </label>
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索原文" aria-label="搜索原文"
              className="min-h-8 min-w-0 flex-1 basis-40 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 outline-none focus:border-[hsl(var(--hairline-strong))] max-sm:min-h-11 max-sm:text-[1.1765rem]" />
            <button type="button" data-action="copy-raw" onClick={() => void copy()} disabled={visible.length === 0} className="min-h-8 rounded-md border border-[hsl(var(--hairline))] px-3 text-muted-foreground hover:text-foreground disabled:opacity-40">
              {copied || `复制 ${visible.length} 行`}
            </button>
          </div>
          {!complete ? <p className="text-[0.6875rem] text-warn">这次发布的完整原文已过保留期，这里只剩当时留下的部分。</p> : null}
        </div>
        <DialogBody className="p-0">
          <div className="px-4 py-2.5 cds-ident text-[0.7188rem] leading-[1.7]">
            {loading ? <div role="status" aria-label="正在读取归档" className="space-y-2 py-1">{['w-3/5', 'w-4/5', 'w-2/5', 'w-3/4'].map((w) => <div key={w} className={`cds-loading-skeleton-line h-3 ${w}`} />)}</div>
              : visible.length === 0 ? <p className="text-muted-foreground">{rows.length ? '没有符合条件的行。' : '这次发布没有留下输出。'}</p>
              : visible.map((r) => (
                <div key={r.log.seq} className="flex gap-2.5 [content-visibility:auto] [contain-intrinsic-size:auto_1.2rem]" data-redraw={r.redraw || undefined}>
                  <span className="w-12 shrink-0 text-right text-muted-foreground/60">{r.log.seq}</span>
                  <span className="shrink-0 text-muted-foreground/70">{formatClock(r.log.at)}</span>
                  <RawText text={r.text} className={r.redraw ? 'text-muted-foreground/60' : toneOf(r.log.level, r.text) === 'error' ? 'text-bad' : toneOf(r.log.level, r.text) === 'warn' ? 'text-warn' : toneOf(r.log.level, r.text) === 'ok' ? 'text-ok' : 'text-foreground/85'} />
                </div>
              ))}
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
