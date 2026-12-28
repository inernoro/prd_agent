import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { PublishedPreviewFrame } from '@/components/web-hosting/PublishedPreviewFrame';
import { FilmDeliveryError } from '@/services/real/directFilm';
import { downloadCloudFilmExport, getCloudFilmExport, queueCloudFilmExport, readCloudFilmFile, readQuickCreationExport, readQuickCreationPlayer, type CloudFilmExport } from '@/services/real/quickCreation';
import { detectBrowserExport, exportFilmInBrowser, type ExportContainer, type ExportProgress } from './filmExportRuntime';
import { formatClock } from './format';
import type { QcRun } from './types';

export function BrowserFilmPlayer({ run, controlsBelow = !!run.project }: { run: QcRun; controlsBelow?: boolean }) {
  // 更换作品或版本时，旧播放包和未执行的点播操作一起释放。
  return <FilmPreview key={JSON.stringify([run.id, run.narrationRevision, run.cover?.revision])} run={run} controlsBelow={controlsBelow} />;
}

function FilmPreview({ run, controlsBelow }: { run: QcRun; controlsBelow: boolean }) {
  const [html, setHtml] = useState('');
  const [error, setError] = useState<string>();
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setHtml('');
    setError(undefined);
    setSlow(false);
    const slowTimer = window.setTimeout(() => setSlow(true), 12_000);
    // 授权、后台准备和素材传输各自计时，避免在最后一次就绪后截断下载。
    const clear = () => window.clearTimeout(slowTimer);
    void readQuickCreationPlayer(run.id, controller.signal).then(value => {
      if (!controller.signal.aborted) setHtml(value);
    }, reason => {
      if (!controller.signal.aborted) setError(reason instanceof FilmDeliveryError ? reason.message : '播放器暂时没读到，作品仍在。');
    }).finally(clear);
    return () => { clear(); controller.abort(); };
  }, [attempt, run.id, run.narrationRevision, run.cover?.revision]);
  const portrait = run.aspect === 'portrait';
  // 项目原作的封面和播放画面始终等大。独立控制区的 84px 与播放器模板的第二行一致。
  const size = controlsBelow
    ? portrait ? 'aspect-[9/16] max-w-[22rem] lg:max-w-[min(22rem,calc((100cqh_-_84px)*9/16))]'
      : 'aspect-video lg:max-w-[calc((100cqh_-_84px)*16/9)]'
    : portrait ? 'aspect-[9/16] max-w-[22rem] lg:max-w-[min(22rem,calc(100cqh*9/16))]'
      : 'aspect-video lg:max-w-[calc(100cqh*16/9)]';
  return (
    <div className="flex min-h-0 flex-col items-center lg:h-full lg:[container-type:size]" data-qc="browser-player" data-aspect={portrait ? 'portrait' : 'landscape'}>
      {error ? <p role="status" className="flex items-center gap-2 text-sm">{error}<Button size="sm" variant="secondary" onClick={() => setAttempt(n => n + 1)}>重新打开</Button></p> : (
        <div className={`relative w-full shrink-0 rounded-xl ${controlsBelow ? 'mb-[84px] min-w-[min(100%,288px)]' : 'overflow-hidden'} ${size}`}>
          <PublishedPreviewFrame frameKey={String(attempt)} pending={!html} name={controlsBelow ? 'map-film-controls-below' : 'map-quick-film'}
            film={{ id: run.id, title: run.title, coverImageUrl: run.cover?.posterUrl, quickAspect: portrait ? 'portrait' : 'landscape' }}
            title={run.status === 'trial-ready' ? '试看' : run.title} sandbox="allow-scripts" allowFullScreen srcDoc={html || undefined}
            className={`block w-full rounded-xl border-0 bg-transparent ${controlsBelow ? 'absolute inset-x-0 top-0 h-[calc(100%_+_84px)]' : 'h-full'}`} />
        </div>
      )}
      {slow && !html && !error && <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
        预览仍在读取，重新读取不会打断导出。<Button size="sm" variant="secondary" onClick={() => setAttempt(n => n + 1)}>重新读取预览</Button>
      </div>}
    </div>
  );
}

function SaveCloudFilm({ run }: { run: QcRun }) {
  const [fetching, setFetching] = useState(false);
  const [offeredSave, setOfferedSave] = useState(false);
  const [progress, setProgress] = useState<number>();
  const [file, setFile] = useState<Blob>();
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState<string>();
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  useEffect(() => {
    if (!file) return;
    const local = URL.createObjectURL(file);
    setUrl(local);
    return () => URL.revokeObjectURL(local);
  }, [file]);

  const download = async (inline: boolean) => {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setError(undefined);
    setFetching(true);
    try {
      if (!inline) {
        setOfferedSave(await downloadCloudFilmExport(run.id, run.title, controller.signal));
        return;
      }
      setProgress(0);
      const blob = await readCloudFilmFile(run.id, controller.signal, setProgress);
      if (!controller.signal.aborted) setFile(blob);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof FilmDeliveryError ? reason.message : '本次下载未完成，请重试下载。');
    } finally {
      job.current = null;
      setFetching(false);
      setProgress(undefined);
    }
  };

  if (url) return <a className="text-sm text-[color:var(--accent-primary)] underline" href={url} download={`${run.title}.mp4`}>保存 MP4 文件</a>;
  if (progress != null) return <div className="flex flex-wrap items-center gap-2 text-xs text-token-secondary">
    <span role="status">正在下载 {progress}%</span>
    <progress aria-label="影片下载进度" value={progress} max={100} className="w-24" />
    <Button size="sm" variant="ghost" onClick={() => job.current?.abort()}>取消下载</Button>
  </div>;
  return <div className="flex flex-wrap items-center gap-2 text-xs text-token-secondary">
    <Button size="sm" variant="secondary" disabled={fetching} onClick={() => void download(false)}>
      {fetching ? '正在获取下载链接' : '下载云端导出的 MP4'}
    </Button>
    {error && <span role="alert">{error}</span>}
    {offeredSave && !fetching && <>
      {!error && '没有收到文件？'}
      <Button size="sm" variant="ghost" onClick={() => void download(true)}>{error ? '重试下载' : '换一种方式下载'}</Button>
    </>}
  </div>;
}

function CloudExport({ run, offerRequest }: { run: QcRun; offerRequest: boolean }) {
  const [result, setResult] = useState<CloudFilmExport>();
  const { status: state, ahead, estimatedMinutes } = result ?? {};
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const active = state === 'queued' || state === 'running';
  const terminal = state === 'done' || state === 'failed';
  useEffect(() => {
    if (terminal) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      const response = await getCloudFilmExport(run.id, controller.signal);
      if (controller.signal.aborted) return;
      if (response.success) {
        setResult(response.data); setError(response.data.error);
        if (response.data.status === 'queued' || response.data.status === 'running') timer = window.setTimeout(poll, 3000);
      } else if (active) timer = window.setTimeout(poll, 4000);
      else setError('暂时无法查询服务器导出状态。');
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, terminal, run.id, reload]);
  const queue = async () => {
    setBusy(true);
    const response = await queueCloudFilmExport(run.id).finally(() => setBusy(false));
    if (response.success) { setResult(response.data); setError(response.data.error); }
    else setError(response.error?.message ?? '暂时没有排进去，可以再试');
  };
  // 缺少标记时沿用原有下载入口。明确无文件的已完成任务只能重查，不能重复排队。
  const unavailable = state === 'done' && result?.downloadAvailable === false;
  if (unavailable || (!state && error)) return <div className="flex flex-wrap items-center gap-2 text-xs" role="status">
    {unavailable ? '云端文件暂时无法下载，请稍后重新查询。' : error}
    <Button size="sm" variant="secondary" onClick={() => { setResult(undefined); setError(undefined); setReload(n => n + 1); }}>重新查询</Button>
  </div>;
  if (!state || (!offerRequest && state === 'none')) return null;
  return <div className="space-y-2" data-qc="cloud-export" data-state={state}>
    {active ? <p className="m-0 text-xs text-token-secondary" role="status">
      {state === 'queued' ? `已交给服务器导出，前面还有 ${ahead} 个${estimatedMinutes ? `，预计约 ${estimatedMinutes} 分钟后可以下载` : ''}。` : '服务器正在合成，可以稍后回来下载。'}
    </p> : state === 'done' ? <SaveCloudFilm run={run} /> : <Button size="sm" variant="secondary" disabled={busy} onClick={() => void queue()}>
      {state === 'failed' ? '重试服务器导出' : '请服务器导出'}
    </Button>}
    {error && <p className="m-0 text-xs" role="alert">{error}</p>}
  </div>;
}

export function BrowserExport({ run }: { run: QcRun }) {
  // 同一作品换配音或封面后，卸载旧版本的合成任务、临时文件和云端下载状态。
  const version = JSON.stringify([run.id, run.narrationRevision, run.cover?.revision]);
  return <FilmExport key={version} run={run} />;
}

function FilmExport({ run }: { run: QcRun }) {
  const [container, setContainer] = useState<ExportContainer | null | undefined>();
  const [frameHtml, setFrameHtml] = useState('');
  const [progress, setProgress] = useState<ExportProgress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [download, setDownload] = useState<{ url: string; name: string }>();
  const iframe = useRef<HTMLIFrameElement | null>(null);
  const job = useRef<AbortController | null>(null);
  const lastUrl = useRef<string | null>(null);
  useEffect(() => {
    let current = true;
    void detectBrowserExport(run.aspect).then(result => { if (current) setContainer(result); });
    return () => { current = false; job.current?.abort(); if (lastUrl.current) URL.revokeObjectURL(lastUrl.current); };
  }, [run.aspect]);

  const start = async () => {
    if (!container || job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    setError(undefined);
    setProgress(undefined);
    if (lastUrl.current) URL.revokeObjectURL(lastUrl.current);
    setDownload(undefined);
    try {
      const { html, bundle } = await readQuickCreationExport(run.id, container, controller.signal).catch((reason: unknown) => {
        if (reason instanceof FilmDeliveryError) throw reason;
        throw new FilmDeliveryError('影片资料没有读完整，请重试导出或选择服务器导出。');
      });
      controller.signal.throwIfAborted();
      const frame = await new Promise<Window>((resolve, reject) => {
        const cleanup = () => {
          window.removeEventListener('message', ready);
          controller.signal.removeEventListener('abort', aborted);
          window.clearTimeout(timer);
        };
        const aborted = () => { cleanup(); reject(controller.signal.reason); };
        const ready = (event: MessageEvent) => {
          const target = iframe.current?.contentWindow;
          if (!target || event.source !== target || event.data?.type !== 'map-film-ready') return;
          cleanup(); resolve(target);
        };
        const timer = window.setTimeout(() => { cleanup(); reject(new Error('导出画面没有就绪')); }, 15_000);
        window.addEventListener('message', ready);
        controller.signal.addEventListener('abort', aborted, { once: true });
        setFrameHtml(html);
      });
      const blob = await exportFilmInBrowser(bundle, frame, container, setProgress, controller.signal);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      lastUrl.current = url;
      setDownload({ url, name: `${run.title}.${container}` });
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '这次没导出成功');
    } finally {
      job.current = null;
      setFrameHtml('');
      setBusy(false);
    }
  };
  if (container === null) return <div className="qc-card mt-3 space-y-1 p-3" data-qc="export-unsupported">
    <div className="text-sm font-medium">这个浏览器不能在本机合成视频</div>
    <p className="m-0 text-xs text-token-secondary">请用电脑上的 Chrome、Edge 或 Safari 打开这一页，也可以排队请服务器导出。</p>
    <CloudExport run={run} offerRequest />
  </div>;
  return (
    <section className="mt-4 space-y-2" data-qc="export-card" data-state={download ? 'done' : busy ? 'exporting' : 'ready'}>
      {/* 部分场景在 prepare 中等待下一帧。隐藏或滚出视口的子帧可能停止绘制，输出分辨率由画布决定。 */}
      {frameHtml && createPortal(
        <iframe ref={node => { iframe.current = node; if (node) node.inert = true; }}
          title="导出画面" sandbox="allow-scripts" srcDoc={frameHtml} aria-hidden="true" tabIndex={-1}
          className="pointer-events-none fixed left-0 top-0 h-2 w-2 border-0 opacity-0" />,
        document.body,
      )}
      <div className="flex flex-wrap items-center gap-2">
        {busy ? <div className="qc-card w-full space-y-2 p-3" role="status">
          <div className="flex items-center gap-2 text-sm"><MapSpinner size={14} />正在用你的浏览器合成 {container?.toUpperCase()}</div>
          <div className="text-xs text-token-secondary">{progress ? `第 ${progress.frame.toLocaleString()} / ${progress.frames.toLocaleString()} 帧 · 已用 ${formatClock(progress.elapsedSec)} · 约还需 ${formatClock(progress.remainSec ?? 0)}` : '正在准备画面与音轨'}。请保持这个页面在前台。</div>
          {progress && <progress aria-label="导出帧数" value={progress.frame} max={progress.frames} className="w-full" />}
          <Button size="sm" variant="secondary" onClick={() => job.current?.abort()}>取消导出</Button>
        </div> : download ? <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
          已导出 {download.name}<a className="text-[color:var(--accent-primary)] underline" href={download.url} download={download.name}>下载文件</a>
        </div> : <Button size="sm" variant="secondary" data-qc="export-start" disabled={!container} onClick={() => void start()}>
          <Download size={14} />导出 {container === 'webm' ? 'WebM' : 'MP4'} 文件
        </Button>}
        <CloudExport run={run} offerRequest={Boolean(container) && !busy && (!download || container === 'webm')} />
      </div>
      {error && <p className="m-0 text-xs text-[color:var(--accent-fg-error)]" role="alert">{error}</p>}
    </section>
  );
}
