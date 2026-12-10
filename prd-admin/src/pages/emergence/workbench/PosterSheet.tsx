import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sparkles } from 'lucide-react';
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

/** 关掉再打开还在画的那一张：服务端照常画完，回来接着等 */
const drawing = new Map<string, { runId: string; at: number }>();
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
  const [run, setRun] = useState(drawing.get(work.id));
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const close = () => useWorkbench.getState().patch({ trying: undefined });

  /* 写好的要求只放一次，之后是用户自己的 */
  useEffect(() => { if (handoff && prompt === undefined) setPrompt(handoff.request); }, [handoff, prompt]);
  const load = useCallback(async () => {
    const result = await getVisualAgentWorkspaceDetail({ id: workspaceId, messageLimit: 1, assetLimit: 60 });
    if (!result.success) { setError(result.error?.message ?? '画过的海报暂时读不出来'); return; }
    setPictures([...(result.data.assets ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }, [workspaceId]);
  useEffect(() => {
    void load();
    void getVisualAgentImageGenModels().then((r) => setPools(r.success ? r.data ?? [] : []));
  }, [load]);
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
        await new Promise((r) => window.setTimeout(r, POLL_MS));
        if (!alive) return;
        const result = await getImageGenRun({ runId: run.runId, includeItems: true, includeImages: true });
        if (!alive || !result.success || !result.data?.run) continue;
        const { status } = result.data.run;
        if (status !== 'Completed' && status !== 'Failed' && status !== 'Cancelled') continue;
        drawing.delete(work.id); setRun(undefined);
        if (status === 'Completed') {
          const url = result.data.items?.find((i) => i.url)?.url;
          await load();
          if (url) setShown(url);
          void useWorkbench.getState().refresh();
        } else setError(status === 'Cancelled' ? '这次停下了，没有画完。可以再画一次。' : result.data.items?.find((i) => i.errorMessage)?.errorMessage ?? '这次没有画出来，可以再画一次。');
        return;
      }
    })();
    return () => { alive = false; window.clearInterval(clock); };
  }, [run, work.id, load]);

  const text = prompt?.trim() ?? '';
  const ready = Boolean(model && size && text) && !run;
  const draw = async () => {
    if (!model || !size || !text) return;
    setError('');
    const key = `emw_${Date.now().toString(36)}`, [w, h] = size.split('x').map(Number);
    const result = await createWorkspaceImageGenRun({
      id: workspaceId,
      input: { prompt: text, targetKey: key, x: (pictures?.length ?? 0) * ((w || 1024) + 48), y: 0, w: w || 1024, h: h || 1024, platformId: 'logical-model', modelId: model.modelName, size, responseFormat: 'url', expectedImageRefCount: 0, userMessageContent: `(@size:${size}) ${text}` },
      idempotencyKey: `imRun_${workspaceId}_${key}`,
    });
    if (!result.success || !result.data?.runId) { setError(result.success ? '没有开始画，请再试一次。' : result.error?.message ?? '没有开始画，请再试一次。'); return; }
    const next = { runId: result.data.runId, at: Date.now() };
    drawing.set(work.id, next); setNow(Date.now()); setRun(next);
  };
  const refine = () => { const path = WORK_REGISTRY.poster.path?.(work); if (!path) return; leaveEmergence(work); navigate(path); };

  const current = shown ?? pictures?.[0]?.url, [sw, sh] = (size ?? '2x3').split('x').map(Number);
  const frame = { aspectRatio: `${sw || 2} / ${sh || 3}` };
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) close(); }} title={`做成海报「${work.title}」`} maxWidth={900} mobileHeight="full" content={
    <div className="emw-poster" data-testid="poster-sheet">
      <div className="emw-poster-stage">
        {run ? <div className="emw-poster-wait" style={frame} role="status" data-testid="poster-drawing"><MapSpinner size={22} /><b>正在画</b><span>已等 {Math.max(0, Math.round((now - run.at) / 1000))} 秒，关掉也会画完</span></div>
          : current ? <img src={current} alt={`海报：${work.title}`} data-testid="poster-preview" />
            : <div className="emw-poster-wait" style={frame}>{pictures ? <span>还没画。看一眼要画什么，点「画出来」</span> : <MapSpinner size={20} />}</div>}
        {(pictures?.length ?? 0) > 1 && <div className="emw-poster-thumbs" role="group" aria-label="最近画的几张">{pictures!.slice(0, 8).map((p) => (
          <button type="button" key={p.id} data-testid="poster-thumb" aria-pressed={p.url === current} onClick={() => setShown(p.url)}><img src={p.url} alt="" /></button>))}</div>}
      </div>
      <div className="emw-poster-side">
        <label><span>画什么</span>
          <textarea data-testid="poster-prompt" rows={9} value={prompt ?? ''} placeholder={handoffError ?? '正在读取这条方向'} onChange={(e) => setPrompt(e.target.value)} /></label>
        {sizes.length > 1 && <label><span>尺寸</span>
          <select data-testid="poster-size" value={size} onChange={(e) => setSize(e.target.value)}>{sizes.map((s) => <option key={s.size} value={s.size}>{s.aspectRatio}（{s.size}）</option>)}</select></label>}
        {error && <p className="emw-error" role="alert">{error}</p>}
        <div className="emw-poster-actions">
          <Button variant="primary" data-testid="poster-draw" disabled={!ready} onClick={() => void draw()}>{run ? <MapSpinner size={14} /> : <Sparkles size={15} />}{pictures?.length ? '再画一张' : '画出来'}</Button>
          <Button variant="ghost" size="sm" data-testid="poster-refine" onClick={refine}>去视觉创作细改</Button>
        </div>
        <small>{model ? `用「${model.name}」画，写在海报上的原文和不能出现的话会自动带上` : pools ? '现在没有能用的生图模型，请联系管理员' : '正在读取生图模型'}</small>
      </div>
    </div>} />;
}
