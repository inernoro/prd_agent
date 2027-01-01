import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AiComposer } from '@/components/design/AiComposer';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { portraitSize } from '@/components/emergence/PosterHandoff';
import { leaveEmergence } from '@/components/emergence/returnTo';
import { useEmergenceHandoff } from '@/components/emergence/useHandoff';
import { WORK_REGISTRY } from '@/components/emergence/works';
import { buildVisualAgentModelOptions, selectVisualModel, visualImageSizeChoices } from '@/pages/ai-chat/visualAgentModelOptions';
import { createWorkspaceImageGenRun, getImageGenRun, getVisualAgentAdapterInfo, getVisualAgentImageGenModels, getVisualAgentWorkspaceDetail } from '@/services';
import type { EmergenceWork } from '@/services/contracts/emergence';
import type { ModelAdapterInfo } from '@/services/contracts/models';
import type { ImageAsset } from '@/services/contracts/visualAgent';
import type { ModelGroupForApp } from '@/types/modelGroup';
import { useSession, useWorkbench } from './store';

/** 同一张海报的创建请求在关闭弹窗后仍可能在路上。 */
const submitting = new Map<string, Promise<Awaited<ReturnType<typeof createWorkspaceImageGenRun>>>>();
const POLL_MS = 3000;

/** 做成海报就在这一页：写好的要求可以改，点「画出来」，画好的就在旁边看 */
export function PosterSheet() {
  const session = useSession();
  const trying = useWorkbench((s) => s.trying);
  const work = session.works.find((w) => w.id === trying && w.kind === 'poster');
  if (!work?.workspaceId) return null;
  return <PosterBody key={work.id} work={work} workspaceId={work.workspaceId} />;
}

function PosterBody({ work, workspaceId }: { work: EmergenceWork; workspaceId: string }) {
  const navigate = useNavigate();
  const { handoff, error: handoffError } = useEmergenceHandoff(work.id);
  const [prompt, setPrompt] = useState<string>();
  const [pools, setPools] = useState<ModelGroupForApp[]>();
  const [info, setInfo] = useState<ModelAdapterInfo | null>();
  const [size, setSize] = useState<string>();
  const [pictures, setPictures] = useState<ImageAsset[]>();
  const [shown, setShown] = useState<string>();
  const [run, setRun] = useState<string>();
  const [sending, setSending] = useState(false);
  const [checking, setChecking] = useState(true);
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [startedAt, setStartedAt] = useState(Date.now);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const close = () => useWorkbench.getState().patch({ trying: undefined });

  /* 写好的要求只放一次，之后是用户自己的 */
  useEffect(() => { if (handoff && prompt === undefined) setPrompt(handoff.request); }, [handoff, prompt]);
  const load = useCallback(async () => {
    const result = await getVisualAgentWorkspaceDetail({ id: workspaceId, messageLimit: 1, assetLimit: 60 });
    if (!result.success) { setError(result.error?.message ?? '画过的海报暂时读不出来'); return; }
    setPictures([...(result.data.assets ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    return result.data;
  }, [workspaceId]);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const pending = await submitting.get(workspaceId);
      if (!alive) return;
      const detail = await load();
      if (!alive) return;
      const runId = pending?.success ? pending.data.runId : undefined;
      if (runId) {
        setRun(runId);
      } else if (detail?.canvas?.payloadJson) {
        // 工作台详情会用服务端仍在执行的任务补齐画布快照。
        try {
          const snapshot = JSON.parse(detail.canvas.payloadJson) as { elements?: Array<{ kind?: string; status?: string; runId?: string; src?: string }> } | null;
          const active = Array.isArray(snapshot?.elements)
            ? [...snapshot.elements].reverse().find((item) => item?.kind === 'image' && item.status === 'running' && !item.src && typeof item.runId === 'string')
            : undefined;
          setRun(active?.runId);
        } catch {
          setError('暂时无法确认海报任务状态，请重试读取。');
          setPictures(undefined);
        }
      }
      setChecking(false);
    })();
    return () => { alive = false; };
  }, [workspaceId, load, checkAttempt]);
  useEffect(() => {
    void getVisualAgentImageGenModels().then((r) => setPools(r.success ? r.data ?? [] : []));
  }, []);
  const model = useMemo(() => pools && selectVisualModel(buildVisualAgentModelOptions(pools), true), [pools]);
  useEffect(() => {
    if (!model?.modelName) return;
    let alive = true;
    void getVisualAgentAdapterInfo(model.modelName).then((r) => { if (alive) setInfo(r.success && r.data?.matched ? r.data : null); });
    return () => { alive = false; };
  }, [model]);
  const sizes = useMemo(() => visualImageSizeChoices(info ?? null), [info]);
  /* 海报默认竖版 */
  useEffect(() => { if (sizes.length && !sizes.some((s) => s.size === size)) setSize(portraitSize(sizes) ?? sizes[0].size); }, [sizes, size]);

  /* 在画：每秒走一下表，隔几秒问一次服务端；关掉页面它照样画完 */
  useEffect(() => {
    if (!run) return;
    let alive = true;
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    void (async () => {
      while (alive) {
        const result = await getImageGenRun({ runId: run, includeItems: true, includeImages: true });
        if (!alive) return;
        if (result.success && result.data.run) {
          const { status, createdAt } = result.data.run;
          const started = Date.parse(createdAt);
          if (Number.isFinite(started)) setStartedAt(started);
          if (status === 'Completed') {
            const url = result.data.items?.find((i) => i.url)?.url;
            await load();
            if (!alive) return;
            if (url) setShown(url);
            setRun(undefined);
            void useWorkbench.getState().refresh();
            return;
          }
          if (status === 'Failed' || status === 'Cancelled') {
            setError(status === 'Cancelled' ? '这次停下了，没有画完。可以再画一次。' : result.data.items?.find((i) => i.errorMessage)?.errorMessage ?? '这次没有画出来，可以再画一次。');
            setRun(undefined);
            return;
          }
        } else if (!result.success && result.error?.code === 'IMAGE_GEN_RUN_NOT_FOUND') {
          setError('这次海报任务已找不到，可以再画一次。');
          setRun(undefined);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, POLL_MS));
      }
    })();
    return () => { alive = false; window.clearInterval(clock); };
  }, [run, load]);

  const text = prompt?.trim() ?? '';
  const busy = checking || sending || Boolean(run);
  const adaptive = info?.sizesNotApplicable === true;
  const requestedSize = adaptive ? undefined : size;
  const retryRead = !pictures && !busy;
  const ready = Boolean(model && (adaptive || requestedSize) && text && pictures) && !busy;
  const draw = async () => {
    if (!ready || !model || submitting.has(workspaceId)) return;
    setError('');
    setSending(true);
    const key = `emw_${crypto.randomUUID()}`;
    const [w, h] = (requestedSize ?? '1024x1024').split('x').map(Number);
    const request = createWorkspaceImageGenRun({
      id: workspaceId,
      input: { prompt: text, targetKey: key, x: (pictures?.length ?? 0) * ((w || 1024) + 48), y: 0, w: w || 1024, h: h || 1024, platformId: 'logical-model', modelId: model.modelName, size: requestedSize, responseFormat: 'url', expectedImageRefCount: 0, userMessageContent: requestedSize ? `(@size:${requestedSize}) ${text}` : text },
      idempotencyKey: `imRun_${workspaceId}_${key}`,
    });
    submitting.set(workspaceId, request);
    try {
      const result = await request;
      if (!result.success || !result.data?.runId) {
        setError(result.success ? '没有开始画，请再试一次。' : result.error?.message ?? '没有开始画，请再试一次。');
        return;
      }
      const now = Date.now();
      setNow(now);
      setStartedAt(now);
      setRun(result.data.runId);
    } finally {
      submitting.delete(workspaceId);
      setSending(false);
    }
  };
  const refine = () => { const path = WORK_REGISTRY.poster.path?.(work); if (!path) return; leaveEmergence(work); navigate(path); };

  const current = shown ?? pictures?.[0]?.url, [sw, sh] = (size ?? '2x3').split('x').map(Number);
  const frame = { aspectRatio: `${sw || 2} / ${sh || 3}` };
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) close(); }} title={`做成海报「${work.title}」`} maxWidth={900} mobileHeight="full" content={
    <div className="emw-poster" data-testid="poster-sheet">
      <div className="emw-poster-stage">
        {run || sending ? <div className="emw-poster-wait" style={frame} role="status" data-testid="poster-drawing"><MapSpinner size={22} /><b>{run ? '正在画' : '正在提交绘制'}</b>{run && <span>已等 {Math.max(0, Math.round((now - startedAt) / 1000))} 秒，关掉也会画完</span>}</div>
          : current ? <img src={current} alt={`海报：${work.title}`} data-testid="poster-preview" />
            : <div className="emw-poster-wait" style={frame}>{checking ? <MapSpinner size={20} /> : pictures ? <span>还没画。看一眼要画什么，点「画出来」</span> : null}</div>}
        {(pictures?.length ?? 0) > 1 && <div className="emw-poster-thumbs" role="group" aria-label="最近画的几张">{pictures!.slice(0, 8).map((p) => (
          <button type="button" key={p.id} data-testid="poster-thumb" aria-pressed={p.url === current} onClick={() => setShown(p.url)}><img src={p.url} alt="" /></button>))}</div>}
      </div>
      <div className="emw-poster-side">
        <label htmlFor="poster-prompt"><span>画什么</span></label>
        <AiComposer id="poster-prompt" textareaProps={{ 'data-testid': 'poster-prompt' }}
          value={prompt ?? ''} onChange={setPrompt} placeholder={handoffError ?? '描述想画的海报'}
          manuscript multilineOnly showLabel label="画什么" testId="poster-draw" hideSend={retryRead}
          sendLabel={pictures?.length ? '再画一张' : '画出来'} disabled={!ready} busy={busy}
          busyLabel={checking ? '读取中' : run ? '正在画' : '提交中'} onSubmit={() => void draw()} />
        {adaptive && <p>尺寸 <b>自适应</b></p>}
        {sizes.length > 1 && <label><span>尺寸</span>
          <select data-testid="poster-size" value={size} onChange={(e) => setSize(e.target.value)}>{sizes.map((s) => <option key={s.size} value={s.size}>{s.aspectRatio}（{s.size}）</option>)}</select></label>}
        {error && <p className="emw-error" role="alert">{error}</p>}
        <div className="emw-poster-actions">
          {retryRead && <Button variant="primary" onClick={() => { setError(''); setChecking(true); setCheckAttempt((n) => n + 1); }}>重试读取海报</Button>}
          <Button variant="ghost" size="sm" data-testid="poster-refine" onClick={refine}>去视觉创作细改</Button>
        </div>
        <small>{model ? `用「${model.name}」画，写在海报上的原文和不能出现的话会自动带上` : pools ? '现在没有能用的生图模型，请联系管理员' : '正在读取生图模型'}</small>
      </div>
    </div>} />;
}
