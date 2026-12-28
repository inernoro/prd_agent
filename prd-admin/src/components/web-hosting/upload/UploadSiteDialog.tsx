import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { ChevronDown, ExternalLink, UploadCloud, WandSparkles } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { SitePreview } from '@/components/SitePreview';
import { Dialog } from '@/components/ui/Dialog';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { toast } from '@/lib/toast';
import { getWebHostingUploadError, isWebHostingVideo, WEB_HOSTING_UPLOAD_ACCEPT } from '@/lib/webHostingUploadLimits';
import { cancelSiteOptimization, resumePendingSiteOptimization, reuploadSite, reviewSiteZip, uploadSite } from '@/services';
import { getUploadProgress, type HostedSite, type HostedSiteOptimizationReviewResult, type ShareLinkItem } from '@/services/real/webPages';
import { QuickSharePopover } from '../QuickSharePopover';
import { toOpenableUrl } from '../siteFormat';
import { buildUploadProgress, fmtBytes, type UnpackFrame } from '../uploadProgress';
import { HomepagePicker } from './HomepagePicker';
import { OptimizationReview } from './OptimizationReview';
import { SiteQuickSettings, SiteTitleField } from './SiteQuickSettings';
import { decideHomepage, readZipFiles, type HomepageSelection, type ZipFileEntry } from './zipPages';

type View =
  | { kind: 'drop' }
  | { kind: 'reading' }
  | { kind: 'pick'; pages: ZipFileEntry[]; files: ZipFileEntry[] }
  | { kind: 'uploading' }
  | { kind: 'failed'; message: string; canRetry: boolean }
  | { kind: 'optimize'; review: HostedSiteOptimizationReviewResult }
  | { kind: 'done'; site: HostedSite; missing?: string };

const isZip = (file: File) => file.name.toLowerCase().endsWith('.zip');
const ABORTED = 'ABORTED';

/**
 * 上传网页：选了文件就传，标题和设置留到传完再改。
 * 中间只在两种情况停下来问人：看不出哪个是首页，或者包里大半文件用不上。
 * 传 item 时是给已有网页换内容，也能直接改它的设置。
 */
export function UploadSiteDialog({ item, folders, inTeam, shareLinks, initialFile, onClose, onSaved, onSharesChanged, onOpenShareSettings, onAiEdit, onGenerate, onNeedsDecision }: {
  item: HostedSite | null;
  folders: string[];
  inTeam: boolean;
  shareLinks: ShareLinkItem[];
  initialFile?: File | null;
  onClose: () => void;
  /** 内容或设置变了；窗口自己决定什么时候关 */
  onSaved: (site: HostedSite, change: 'created' | 'replaced' | 'settings') => void;
  onSharesChanged: () => void;
  onOpenShareSettings: (siteId: string) => void;
  onAiEdit: (site: HostedSite) => void;
  onGenerate: () => void;
  /** 窗口已经关掉，后台检查完却需要人来选怎么发布 */
  onNeedsDecision: (item: HostedSite | null) => void;
}) {
  const isMobile = useIsMobile();
  const [view, setView] = useState<View>({ kind: 'drop' });
  const [file, setFile] = useState<File | null>(initialFile ?? null);
  const [editing, setEditing] = useState(item);
  const [pages, setPages] = useState<{ pages: ZipFileEntry[]; files: ZipFileEntry[] } | null>(null);
  const selectionRef = useRef<HomepageSelection>({});
  const closedRef = useRef(false);
  /** 正在换首页的那个刚传好的网页；没有就是第一次传 */
  const targetRef = useRef(item);

  const [sent, setSent] = useState({ loaded: 0, total: 0 });
  const [elapsed, setElapsed] = useState(0);
  const [unpack, setUnpack] = useState<UnpackFrame | null>(null);
  const [stage, setStage] = useState('');
  const startedAtRef = useRef(0);
  const uploadIdRef = useRef('');
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** 找回上次检查的请求；用户选了新文件就作废，不能让旧结果盖掉新上传 */
  const resumeRef = useRef<AbortController | null>(null);
  const uploading = view.kind === 'uploading';

  // 严格模式会把挂载副作用跑两遍，所以每次挂载都要回到「开着」
  useEffect(() => { closedRef.current = false; return () => { closedRef.current = true; }; }, []);

  useEffect(() => {
    if (!uploading) return;
    let alive = true;
    const clock = setInterval(() => setElapsed(Date.now() - startedAtRef.current), 400);
    const poll = async () => {
      if (!uploadIdRef.current) return;
      const res = await getUploadProgress(uploadIdRef.current);
      if (alive && res.success && !res.data.pending) setUnpack(res.data);
    };
    const poller = setInterval(() => { void poll(); }, 1000);
    return () => { alive = false; clearInterval(clock); clearInterval(poller); };
  }, [uploading]);

  const fail = useCallback((message: string, canRetry: boolean) => {
    if (closedRef.current) toast.error('网页没有传上去', message);
    else setView({ kind: 'failed', message, canRetry });
  }, []);

  const finish = useCallback((site: HostedSite, missing?: string) => {
    const replaced = targetRef.current !== null;
    onSaved(site, replaced ? 'replaced' : 'created');
    if (closedRef.current) {
      toast.success(replaced ? '内容已更新' : '网页已传好', `「${site.title || site.entryFile}」在网页库里`);
      if (missing) toast.warning('可能缺图或样式', missing, Infinity);
      return;
    }
    targetRef.current = site;
    setView({ kind: 'done', site, missing });
  }, [onSaved]);

  const settleReview = useCallback((review: HostedSiteOptimizationReviewResult) => {
    if (review.outcome === 'optimization-recommended') {
      if (closedRef.current) {
        toast.action('还差一步才能发布', { message: '包里很多文件用不上，选一下怎么发布', duration: Infinity, type: 'warning', action: { label: '去选', onClick: () => onNeedsDecision(targetRef.current) } });
      } else setView({ kind: 'optimize', review });
      return;
    }
    if (!review.site) { fail('服务端没有返回这个网页，请重新上传', true); return; }
    finish(review.site, review.analysis?.warnings.find((text) => text.includes('包里没有的文件')));
  }, [fail, finish, onNeedsDecision]);

  const send = useCallback(async (next: File, selection: HomepageSelection) => {
    selectionRef.current = selection;
    startedAtRef.current = Date.now();
    // 视频由分片会话返回保存进度，无需轮询 ZIP 解包进度。
    uploadIdRef.current = isWebHostingVideo(next) ? '' : crypto.randomUUID();
    const controller = new AbortController();
    abortRef.current = controller;
    xhrRef.current = null;
    setElapsed(0);
    setUnpack(null);
    setStage('');
    setSent({ loaded: 0, total: next.size });
    setView({ kind: 'uploading' });
    const onProgress = (loaded: number, total: number) => setSent({ loaded, total });
    const onStart = (xhr: XMLHttpRequest) => { xhrRef.current = xhr; };
    const target = targetRef.current;
    try {
      if (isZip(next)) {
        const res = await reviewSiteZip({ file: next, ...selection, targetSiteId: target?.id, uploadId: uploadIdRef.current, onProgress, onStart, onStage: setStage, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (res.success) settleReview(res.data);
        else if (res.error?.code !== ABORTED) fail(res.error?.message || '请稍后重试', true);
        return;
      }
      const res = target
        ? await reuploadSite(target.id, next, uploadIdRef.current, controller.signal, { onProgress, onStage: setStage })
        : await uploadSite({ file: next, uploadId: uploadIdRef.current, onProgress, onStart, onStage: setStage, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (res.success) finish(res.data);
      else if (res.error?.code !== ABORTED) fail(res.error?.message || '请稍后重试', true);
    } catch (reason) {
      if (controller.signal.aborted) return;
      fail(reason instanceof Error ? reason.message : '网络断了，请稍后重试', true);
    }
  }, [fail, finish, settleReview]);

  const choose = useCallback(async (next: File) => {
    resumeRef.current?.abort();
    setFile(next);
    setPages(null);
    const sizeError = getWebHostingUploadError(next);
    if (sizeError) { fail(sizeError, false); return; }
    if (!isZip(next)) { await send(next, {}); return; }
    setView({ kind: 'reading' });
    let selection: HomepageSelection = {};
    try {
      const files = await readZipFiles(next);
      const decision = decideHomepage(files, next.name);
      if (decision.kind === 'ask') {
        const found = { pages: decision.pages, files };
        setPages(found);
        if (!closedRef.current) setView({ kind: 'pick', ...found });
        return;
      }
      selection = decision.selection;
    } catch {
      // 浏览器读不了目录时交给服务端检查，它会给出具体原因
    }
    if (!closedRef.current) await send(next, selection);
  }, [fail, send]);

  // 从投放面板或替换确认带着文件进来：直接开始；否则看看上次有没有没走完的检查
  const enteredRef = useRef(false);
  useEffect(() => {
    if (enteredRef.current) return;
    enteredRef.current = true;
    if (initialFile) { void choose(initialFile); return; }
    void (async () => {
      let shown = false;
      const controller = new AbortController();
      resumeRef.current = controller;
      const pending = await resumePendingSiteOptimization({
        targetSiteId: item?.id,
        signal: controller.signal,
        onStage: (text) => {
          if (closedRef.current || controller.signal.aborted) return;
          setStage(text);
          if (!shown) { shown = true; startedAtRef.current = Date.now(); setView((current) => current.kind === 'drop' ? { kind: 'uploading' } : current); }
        },
      });
      if (!pending || closedRef.current || controller.signal.aborted) return;
      if (pending.success) settleReview(pending.data);
      else if (shown) fail(pending.error?.message || '上次的文件没有处理完，请重新选择', false);
    })();
  }, [choose, fail, initialFile, item?.id, settleReview]);

  const stop = () => {
    // 同时停止当前请求和后续分片、轮询。
    xhrRef.current?.abort();
    abortRef.current?.abort();
    // 仅整文件替换的 fetch 没有字节进度，按可能送达提醒。
    const delivered = (sent.total > 0 && sent.loaded >= sent.total)
      || (targetRef.current !== null && file !== null && !isZip(file) && !isWebHostingVideo(file));
    if (delivered) toast.info('已停止等待', '文件已经全部送达，服务端可能仍会做完，稍后看一眼列表。');
    setView({ kind: 'drop' });
  };
  const restart = () => { targetRef.current = item; setFile(null); setPages(null); setView({ kind: 'drop' }); };
  const close = () => {
    if (view.kind === 'optimize' && view.review.sessionId) void cancelSiteOptimization(view.review.sessionId);
    if (uploading) toast.info('在后台继续传', '传好会告诉你');
    onClose();
  };
  const updateSettings = (site: HostedSite) => {
    onSaved(site, 'settings');
    if (view.kind === 'done') setView({ ...view, site });
    else setEditing(site);
  };

  /** 已经发布过、正在换首页：取消就回到完成页，不能把刚传好的网页弄丢 */
  const published = view.kind === 'pick' && targetRef.current !== item ? targetRef.current : null;
  const showEdit = editing !== null && view.kind === 'drop';
  const title = showEdit ? '网页设置'
    : view.kind === 'pick' ? '哪个是首页？'
    : view.kind === 'uploading' || view.kind === 'reading' ? '正在上传'
    : view.kind === 'failed' ? '没传上去'
    : view.kind === 'optimize' ? '要不要精简一下？'
    : view.kind === 'done' ? (item ? '内容已更新' : '可以打开了')
    : '上传网页';

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) close(); }}
      maxWidth={view.kind === 'pick' ? 720 : 520}
      contentStyle={isMobile ? { width: '100vw', maxWidth: '100vw', height: '100dvh', maxHeight: '100dvh', borderRadius: 0 } : undefined}
      title={<span className="text-[16px]">{title}</span>}
      content={<div className="px-1 pb-1">
        {showEdit && (
          <div>
            <SiteTitleField site={editing} onChange={updateSettings} />
            <p className="mb-3 text-[13px] text-token-muted">{editing.files.length.toLocaleString()} 个文件，{fmtBytes(editing.totalSize)}</p>
            <DropZone compact onFile={(next) => { void choose(next); }} />
            <div className="mt-3"><SiteQuickSettings site={editing} folders={folders} inTeam={inTeam} onChange={updateSettings} /></div>
          </div>
        )}
        {view.kind === 'drop' && !showEdit && (
          <>
            <DropZone onFile={(next) => { void choose(next); }} />
            <button type="button" data-tour-id="webpages-knowledge-generate" onClick={onGenerate} className="mt-3 flex h-9 items-center gap-1.5 text-[13px] text-token-secondary hover:underline">
              <WandSparkles size={14} />没有现成的文件，让 AI 生成一个
            </button>
          </>
        )}
        {view.kind === 'reading' && <Progress name={file?.name} title="正在看包里有哪些网页" detail="" ratio={null} />}
        {view.kind === 'pick' && (
          <HomepagePicker pages={view.pages} files={view.files} onPick={(selection) => { if (file) void send(file, selection); }}
            cancelLabel={published ? '不换了' : '换一个文件'} onCancel={published ? () => setView({ kind: 'done', site: published }) : restart} />
        )}
        {uploading && <UploadingView name={file?.name} sent={sent} elapsed={elapsed} unpack={unpack} stage={stage} onStop={file ? stop : undefined} onBackground={close} />}
        {view.kind === 'failed' && (
          <div>
            <p role="alert" className="text-[15px] leading-relaxed text-token-primary">{view.message}</p>
            {file && <p className="mt-1.5 text-[13px] text-token-muted [overflow-wrap:anywhere]">你选的文件：{file.name}，{fmtBytes(file.size)}</p>}
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="secondary" onClick={restart}>换一个文件</Button>
              {view.canRetry && file && <Button variant="primary" onClick={() => { void send(file, selectionRef.current); }}>再试一次</Button>}
            </div>
          </div>
        )}
        {view.kind === 'optimize' && (
          <OptimizationReview
            review={view.review}
            onSaved={(site) => finish(site)}
            onCancel={() => { if (view.review.sessionId) void cancelSiteOptimization(view.review.sessionId); restart(); }}
          />
        )}
        {view.kind === 'done' && (
          <DoneView
            site={view.site} missing={view.missing} folders={folders} inTeam={inTeam} shareLinks={shareLinks}
            onChange={updateSettings} onSharesChanged={onSharesChanged}
            onOpenShareSettings={() => onOpenShareSettings(view.site.id)} onAiEdit={() => onAiEdit(view.site)}
            onChangeHomepage={pages ? () => setView({ kind: 'pick', ...pages }) : undefined}
            onAgain={item ? undefined : restart}
          />
        )}
      </div>}
    />
  );
}

function DropZone({ compact = false, onFile }: { compact?: boolean; onFile: (file: File) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const next = event.dataTransfer.files[0];
    if (next) onFile(next);
  };
  return (
    <>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(event) => { event.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        title="HTML、ZIP、Markdown、PDF、图片、视频。视频最大 2 GB，ZIP 最大 5000 MB，其他文件最大 500 MB"
        className={`flex w-full items-center justify-center rounded-xl text-token-primary transition-colors ${compact ? 'h-14 gap-2 text-[14px]' : 'h-[210px] flex-col gap-2.5 text-[16px]'}`}
        style={{ border: `1px dashed ${over ? 'var(--accent-primary)' : 'var(--border-default)'}`, background: over ? 'var(--nested-block-bg)' : 'transparent' }}
      >
        <UploadCloud size={compact ? 18 : 26} className="text-token-muted" aria-hidden />
        {compact ? '换成新文件' : <><span className="md:hidden">点这里选文件</span><span className="hidden md:inline">把文件拖进来，或点这里选</span></>}
        {!compact && <span className="text-[13px] text-token-muted">支持网页、ZIP、Markdown、PDF、图片和视频<br />单个视频最大 2 GB</span>}
      </button>
      <input ref={inputRef} type="file" accept={WEB_HOSTING_UPLOAD_ACCEPT} className="hidden"
        onChange={(event) => { const next = event.target.files?.[0]; event.target.value = ''; if (next) onFile(next); }} />
    </>
  );
}

function Progress({ name, title, detail, ratio }: { name?: string; title: string; detail: string; ratio: number | null }) {
  return (
    <div>
      {name && <p className="truncate text-[15px] text-token-primary" title={name}>{name}</p>}
      <p role="status" className="mb-4 mt-1 text-[13px] text-token-muted">{[title, detail].filter(Boolean).join('，')}</p>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-token-nested">
        <div className={`h-full rounded-full ${ratio === null ? 'animate-pulse' : ''}`}
          style={{ width: `${Math.round((ratio ?? 1) * 100)}%`, background: 'var(--accent-primary)', transition: 'width 300ms ease-out' }} />
      </div>
    </div>
  );
}

function UploadingView({ name, sent, elapsed, unpack, stage, onStop, onBackground }: {
  name?: string; sent: { loaded: number; total: number }; elapsed: number; unpack: UnpackFrame | null; stage: string;
  onStop?: () => void; onBackground: () => void;
}) {
  const progress = buildUploadProgress(sent.loaded, sent.total, elapsed, unpack);
  // 服务端报不出第几个文件时，满格的进度条要有动静，不能装成已经完成
  const unknown = progress.phase === 'processing' && progress.steps.length === 0;
  return (
    <div>
      <Progress name={name} title={stage || progress.title} detail={progress.detail} ratio={unknown ? null : progress.ratio} />
      <div className="mt-6 flex justify-end gap-2">
        {onStop && <Button variant="ghost" onClick={onStop}>停止</Button>}
        <Button variant="secondary" onClick={onBackground}>在后台继续</Button>
      </div>
    </div>
  );
}

function DoneView({ site, missing, folders, inTeam, shareLinks, onChange, onSharesChanged, onOpenShareSettings, onAiEdit, onChangeHomepage, onAgain }: {
  site: HostedSite; missing?: string; folders: string[]; inTeam: boolean; shareLinks: ShareLinkItem[];
  onChange: (site: HostedSite) => void; onSharesChanged: () => void; onOpenShareSettings: () => void; onAiEdit: () => void;
  onChangeHomepage?: () => void; onAgain?: () => void;
}) {
  const [sharing, setSharing] = useState(false);
  const [more, setMore] = useState(false);
  return (
    <div>
      <div className="site-thumb w-full" style={{ aspectRatio: '16 / 10' }}>
        <SitePreview site={site} url={site.siteUrl} className="h-full w-full" />
      </div>
      <div className="mt-3"><SiteTitleField site={site} onChange={onChange} /></div>
      {onChangeHomepage && (
        <p className="text-[13px] text-token-muted">
          首页是 {site.entryFile}
          <button type="button" onClick={onChangeHomepage} className="ml-2 text-token-secondary underline underline-offset-2">换一页</button>
        </p>
      )}
      {missing && <p role="status" className="mt-3 rounded-lg bg-token-nested px-3 py-2.5 text-[13px] leading-relaxed text-token-secondary [overflow-wrap:anywhere]">{missing}。页面上可能缺图或样式。</p>}
      {sharing ? (
        <div className="mt-4">
          <QuickSharePopover inline createOnOpen site={site} links={shareLinks} onLinksChanged={onSharesChanged} onOpenAdvanced={onOpenShareSettings} />
        </div>
      ) : (
        <Button variant="primary" className="mt-4 w-full" onClick={() => setSharing(true)}>分享</Button>
      )}
      <div className="mt-2 grid grid-cols-2 gap-2">
        <Button variant="secondary" onClick={() => window.open(toOpenableUrl(site.siteUrl, window.location.origin), '_blank', 'noopener')}><ExternalLink size={14} />打开</Button>
        <Button variant="secondary" onClick={onAiEdit}><WandSparkles size={14} />让 AI 改</Button>
      </div>
      <div className="mt-2 flex items-center justify-between">
        <button type="button" aria-expanded={more} onClick={() => setMore((open) => !open)} className="flex h-10 items-center gap-1 text-[13px] text-token-secondary">
          更多设置<ChevronDown size={14} className={more ? 'rotate-180' : ''} />
        </button>
        {onAgain && <button type="button" onClick={onAgain} className="h-10 text-[13px] text-token-secondary">再传一个</button>}
      </div>
      {more && <SiteQuickSettings site={site} folders={folders} inTeam={inTeam} onChange={onChange} />}
    </div>
  );
}
