/**
 * 发布执行过程面板：把逐行追加的原始输出还原成「每一步做到哪了」。
 *
 * 用户原话：「本来是动态刷新，结果在我这里显示排山倒海的日志」。原因与还原规则见 lib/releaseLogFold.ts。
 * 本面板只做展示：
 *   - 关键行（被拦住、告警、错误、证据文件）置顶，不随滚动消失；
 *   - 正在进行的那一步：一条原地刷新的进度条 + 转圈的行原地更新，不往下追加；
 *   - 原文（含每一次重画）随时可看，在浮层里筛选、搜索、复制。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, CircleDot, Loader2, XCircle } from 'lucide-react';
import { foldReleaseLogs, summarizeStep, type FoldedLine, type FoldedStep, type FoldedTone } from '@/lib/releaseLogFold';
import type { ReleaseLogEntry } from './types';
import { clock as formatClock, spanText } from '@/pages/release-hub/hubModel';

export type StepState = 'pending' | 'running' | 'done' | 'failed';

export interface ReleaseLogStep {
  id: string;
  label: string;
  state: StepState;
  command?: string;
  durationMs?: number;
}

const TONE: Record<FoldedTone, string> = {
  error: 'text-bad',
  warn: 'text-warn',
  command: 'text-foreground',
  ok: 'text-ok',
  plain: 'text-muted-foreground',
};

/** spin 只给页面上唯一的那一处「进行中」：没有显卡的机器上每个转圈都在占处理器 */
function StepIcon({ state, spin = false }: { state: StepState; spin?: boolean }): JSX.Element {
  if (state === 'done') return <CheckCircle2 className="h-4 w-4 text-ok" aria-label="已完成" />;
  if (state === 'failed') return <XCircle className="h-4 w-4 text-bad" aria-label="失败" />;
  if (state === 'running') return spin
    ? <Loader2 className="h-4 w-4 animate-spin text-primary motion-reduce:animate-none" aria-label="进行中" />
    : <CircleDot className="h-4 w-4 text-primary" aria-label="进行中" />;
  return <CircleDashed className="h-4 w-4 text-muted-foreground/60" aria-label="未开始" />;
}

/** compose 用一串空格把用时、大小对齐到右边；窄屏上那串空格会把行撑出面板，拆成正文和靠右的一列 */
const PADDED_COLUMN = /^(.*\S)\s{3,}(\S+)\s*$/;

function Line({ line, showTime = true }: { line: FoldedLine; showTime?: boolean }): JSX.Element {
  const column = line.text.match(PADDED_COLUMN);
  return (
    <div className="cds-log-line flex gap-2.5" data-tone={line.tone} data-live={line.live || undefined}>
      {showTime ? <span className="shrink-0 text-muted-foreground/70">{formatClock(line.at)}</span> : null}
      <span className={`flex min-w-0 flex-1 gap-3 ${TONE[line.tone]}`}>
        <span className="min-w-0 whitespace-pre-wrap break-words">
          {line.live ? <CircleDot className="mr-1.5 inline h-3 w-3 align-[-2px] text-warn" aria-label="还在进行" /> : null}
          {column ? column[1] : line.text}
        </span>
        {column ? <span className="ml-auto shrink-0 text-muted-foreground">{column[2]}</span> : null}
      </span>
    </div>
  );
}

/** 进行中那一步的进度：一条原地刷新的进度条，代替成百上千行重画 */
/** 正文行，进度条插在它在终端里的位置；offset 是 lines 在整步里的起点（只显示最后若干行时用） */
function StepLines({ step, lines, offset = 0, running }: { step: FoldedStep; lines: ReadonlyArray<FoldedStep['lines'][number]>; offset?: number; running: boolean }): JSX.Element {
  const at = step.progressAt ?? step.lines.length;
  const insert = Math.min(Math.max(at - offset, 0), lines.length);
  return (
    <>
      {lines.slice(0, insert).map((line) => <div key={`${line.seq}-${line.text}`} data-seq={line.seq}><Line line={line} /></div>)}
      <ProgressRow step={step} running={running} />
      {lines.slice(insert).map((line) => <div key={`${line.seq}-${line.text}`} data-seq={line.seq}><Line line={line} /></div>)}
    </>
  );
}

function ProgressRow({ step, running }: { step: FoldedStep; running: boolean }): JSX.Element | null {
  if (!step.progress) return null;
  const { label, done, total } = step.progress;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const finished = !running || done >= total;
  return (
    <div className="my-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2.5 py-2" aria-label={`${label}进度`} data-progress={`${done}/${total}`}>
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[0.6875rem]">
        <span className="text-foreground">{label}</span>
        <span className="text-muted-foreground">{done}/{total}{finished ? ' · 完成' : ''}</span>
      </div>
      <div className="h-1 overflow-hidden rounded bg-[hsl(var(--surface-sunken))]" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
        <div className={`h-full rounded transition-[width] duration-300 motion-reduce:transition-none ${finished ? 'bg-ok' : 'bg-primary'}`} style={{ width: `${pct}%` }} />
      </div>
      {step.redraws > 0 ? <p className="mt-1.5 text-[0.6875rem] text-muted-foreground">终端重画 {step.redraws} 行已合并为当前画面</p> : null}
    </div>
  );
}

function KeyLines({ lines, onJump }: { lines: FoldedLine[]; onJump?: (line: FoldedLine) => void }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  if (lines.length === 0) return null;
  const bad = lines.some((l) => l.tone === 'error');
  // 拦住和错误排在告警前面：先看到挡住发布的那几条
  const sorted = [...lines].sort((a, b) => Number(b.tone === 'error') - Number(a.tone === 'error'));
  const shown = open ? sorted : sorted.slice(0, 3);
  return (
    <section aria-label="关键行" data-key-lines={lines.length} className={`shrink-0 border-b px-3.5 py-2 border-l-4 border-b-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] ${bad ? 'border-l-bad' : 'border-l-warn'}`}>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className={`flex items-center gap-1.5 text-[0.6875rem] font-semibold ${bad ? 'text-bad' : 'text-warn'}`}>
          <AlertTriangle className="h-3.5 w-3.5" />关键行 {lines.length}
        </span>
        {lines.length > 3 ? (
          <button type="button" className="text-[0.6875rem] text-muted-foreground hover:text-foreground" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? '收起' : `还有 ${lines.length - 3} 条`}
          </button>
        ) : null}
      </div>
      <ul className="flex flex-col gap-0.5 cds-ident text-[0.6875rem] leading-[1.6]">
        {shown.map((line) => (
          <li key={`${line.seq}-${line.text}`} className="flex min-w-0 gap-2">
            <button type="button" className={`min-w-0 break-words text-left hover:underline ${TONE[line.tone]}`} onClick={() => onJump?.(line)}>
              {line.text.trim()}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface ReleaseLogPanelProps {
  logs: ReadonlyArray<ReleaseLogEntry>;
  steps: ReadonlyArray<ReleaseLogStep>;
  running: boolean;
  /** 标题左侧的分区名：实时 / 上次已知 / 历史 */
  label: string;
  following: boolean;
  onToggleFollow: () => void;
  onOpenRaw: () => void;
  /** 原文开头是否已经不在了（只剩最近一段时，第一行的序号大于 1） */
  truncatedBefore?: number;
  emptyText?: string;
  compact?: boolean;
}

export function ReleaseLogPanel(props: ReleaseLogPanelProps): JSX.Element {
  const { logs, steps, running, label, following, onToggleFollow, onOpenRaw, truncatedBefore, emptyText, compact } = props;
  const order = useMemo(() => steps.map((s) => s.id), [steps]);
  const folded = useMemo(() => foldReleaseLogs(logs, order), [logs, order]);
  const stepOf = useMemo(() => new Map(folded.steps.map((s) => [s.id, s])), [folded]);
  const current = steps.find((s) => s.state === 'failed') ?? steps.find((s) => s.state === 'running') ?? [...steps].reverse().find((s) => stepOf.has(s.id));
  const scrollRef = useRef<HTMLDivElement>(null);

  // 打开时停在末尾（终端的习惯：最新的、出错的都在最后）；之后只在「跟随最新」时自动滚
  const settled = useRef(false);
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (following || (!settled.current && logs.length > 0)) { node.scrollTop = node.scrollHeight; settled.current = logs.length > 0; }
  }, [folded, following, logs.length]);

  const jump = (line: FoldedLine): void => {
    window.setTimeout(() => {
      const node = scrollRef.current?.querySelector<HTMLElement>(`[data-seq="${line.seq}"]`);
      node?.scrollIntoView({ block: 'center' });
      // 跳过去的那一行闪一下底色，眼睛才找得到（只改颜色，不位移）
      node?.animate([{ backgroundColor: 'hsl(var(--warn) / 0.28)' }, { backgroundColor: 'transparent' }], { duration: 1400, easing: 'ease-out' });
      node?.setAttribute('data-jumped', 'true');
    }, 30);
    if (following) onToggleFollow();
  };

  const header = (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-[hsl(var(--hairline)/0.6)] px-3.5 py-2.5">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="cds-ident text-[0.6875rem] uppercase tracking-[0.14em] text-muted-foreground">{label}</span>
        {folded.rawCount > 0 ? (
          <span className="truncate text-[0.6875rem] text-muted-foreground" title="原文按终端还原：光标上移后重画的行合并成最后一屏，原文仍完整保留">
            {folded.lineCount} 行{folded.redraws > 0 ? ` · 已合并 ${folded.redraws} 行重画` : ''}
          </span>
        ) : null}
      </span>
      <span className="flex flex-wrap items-center gap-2 [&>button]:h-6 [&>button]:rounded-md [&>button]:border [&>button]:border-[hsl(var(--hairline))] [&>button]:px-2.5 [&>button]:text-[0.6875rem]">
        <button type="button" data-action="open-raw" onClick={onOpenRaw} disabled={logs.length === 0} className="text-muted-foreground hover:text-foreground disabled:opacity-40">原文</button>
        {running ? (
          <button type="button" onClick={onToggleFollow} aria-pressed={following} className={following ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}>
            {following ? '跟随最新' : '已暂停跟随'}
          </button>
        ) : null}
      </span>
    </div>
  );

  const truncatedNote = truncatedBefore && truncatedBefore > 1 ? (
    <p className="mb-2 rounded border border-[hsl(var(--hairline))] px-2 py-1.5 text-[0.6875rem] text-muted-foreground">
      开头 {truncatedBefore - 1} 行没有留下来，这里从第 {truncatedBefore} 行开始。
    </p>
  ) : null;

  const onScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    const node = event.currentTarget;
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
    if (!atBottom && following) onToggleFollow();
    // 自己翻回底部就接着跟（终端的习惯）
    else if (atBottom && !following && running && settled.current) onToggleFollow();
  };

  const body = (() => {
    if (logs.length === 0) return <p className="text-muted-foreground">{emptyText ?? '还没有输出。'}</p>;
    return <>{truncatedNote}<StepCards folded={folded} steps={steps} running={running} current={current?.id} /></>;
  })();

  return (
    <section data-release-log-panel className="cds-hairline flex min-h-0 flex-1 flex-col overflow-hidden rounded-[0.875rem] border bg-[hsl(var(--surface-sunken))]">
      {header}
      <KeyLines lines={folded.keyLines} onJump={jump} />
      <div ref={scrollRef} onScroll={onScroll} className={`min-h-0 flex-1 overflow-auto px-3.5 py-2.5 cds-ident text-[0.7188rem] leading-[1.75] ${compact ? '' : 'max-xl:max-h-[30rem]'}`}>
        {body}
      </div>
    </section>
  );
}

/** 步骤和输出合成一列 */
function StepCards({ folded, steps, running, current }: { folded: ReturnType<typeof foldReleaseLogs>; steps: ReadonlyArray<ReleaseLogStep>; running: boolean; current?: string }): JSX.Element {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const stepOf = new Map(folded.steps.map((s) => [s.id, s]));
  return (
    <ol className="flex flex-col gap-1.5 font-sans" aria-label="执行步骤">
      {steps.map((meta) => {
        const step = stepOf.get(meta.id);
        const expanded = open[meta.id] ?? (meta.id === current && (meta.state === 'running' || meta.state === 'failed'));
        const summary = summarizeStep(step, meta.state === 'failed');
        const visible = step ? (expanded ? step.lines.slice(-40) : []) : [];
        return (
          <li key={meta.id} data-step={meta.id} data-state={meta.state} className={`rounded-[0.625rem] border ${meta.state === 'failed' ? 'border-bad/40' : meta.state === 'running' ? 'border-primary/30 bg-primary/[0.05]' : 'border-[hsl(var(--hairline))]'}`}>
            <button type="button" aria-expanded={expanded} disabled={!step} onClick={() => setOpen((cur) => ({ ...cur, [meta.id]: !expanded }))}
              className="flex w-full min-w-0 items-start gap-2.5 rounded-[0.625rem] px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 disabled:cursor-default">
              <span className="mt-0.5 shrink-0"><StepIcon state={meta.state} /></span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 text-xs font-medium">{meta.label}
                  {step?.redraws ? <span className="font-normal text-muted-foreground">· 合并重画 {step.redraws} 行</span> : null}
                </span>
                {!expanded && summary ? <span className="mt-0.5 block truncate cds-ident text-[0.6875rem] text-muted-foreground">{summary}</span> : null}
                {!step && meta.command ? <span className="mt-0.5 block truncate cds-ident text-[0.6875rem] text-muted-foreground">{meta.command}</span> : null}
              </span>
              <span className="shrink-0 cds-ident text-[0.6875rem] text-muted-foreground">{meta.durationMs === undefined ? '' : spanText(meta.durationMs)}</span>
              {step ? (expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />) : <span className="w-3.5" />}
            </button>
            {expanded && step ? (
              <div className="border-t border-[hsl(var(--hairline)/0.6)] px-3 py-2 cds-ident text-[0.7188rem] leading-[1.75]">
                {step.lines.length > visible.length ? <p className="mb-1 text-[0.6875rem] text-muted-foreground">前 {step.lines.length - visible.length} 行在原文里</p> : null}
                <StepLines step={step} lines={visible} offset={step.lines.length - visible.length} running={running && meta.state === 'running'} />
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
