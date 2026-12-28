import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { videoPath } from '@/components/emergence/Handoff';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { createQuickCreationRun, getQuickCreationSourceDefaults, listQuickCreationSourceJobs, listQuickCreationTemplates, getQuickCreationNarration } from '@/services/real/quickCreation';
import { getEmergenceHandoffByEntry, getEmergenceHandoffBySite } from '@/services';
import { cn } from '@/lib/cn';
import { AspectOptions, DurationOptions, TrialToggle } from './Duration';
import { XiaoheSamples } from './XiaoheSamples';
import { defaultNarration, narrationIssue, NarrationSettings, refreshNarrationChoice } from './NarrationSettings';
import { CompactStyleBrowser, useStyleFilter } from './StyleLibrary';
import type { DurationChoice, QcAspect, QcSourceDefaults, QcSourceIdentity, QcSourceVideoJob, QcNarrationOptions, QcNarrationChoice, QcTemplate, QcTemplateCategory } from './types';
import './quickCreation.css';

export function useQuickVideoSourceJobs(kind: QcSourceIdentity['kind'], ids: string[], storeId?: string) {
  const key = ids.join(',');
  const scope = JSON.stringify([kind, key, storeId]);
  const [result, setResult] = useState<{ scope: string; items: Record<string, QcSourceVideoJob> }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const requested = key.split(',');
        const results = await Promise.all(Array.from({ length: Math.ceil(requested.length / 60) }, (_, i) =>
          listQuickCreationSourceJobs(kind, requested.slice(i * 60, i * 60 + 60), storeId, controller.signal)));
        if (!controller.signal.aborted && results.every(result => result.success))
          setResult({ scope, items: Object.assign({}, ...results.flatMap(result => result.success ? [result.data.items] : [])) });
      } catch {
        // A temporary refresh failure leaves the last confirmed badges visible.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 15_000);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [kind, key, scope, storeId, revision]);
  return { jobs: result?.scope === scope ? result.items : {}, refresh: () => setRevision(value => value + 1) };
}

export function quickVideoJobLabel(job: QcSourceVideoJob) {
  if (job.status === 'done') return job.linked ? '视频好了 · 已关联' : '视频好了';
  if (job.status === 'paused') return '视频已暂停 · 点开继续';
  if (job.status === 'failed') return '视频需要处理';
  if (job.status === 'trial-ready') return '试看待确认';
  if (job.status === 'queued') return '视频排队中';
  const time = job.expectedAt ? new Date(job.expectedAt) : null;
  return time && time.getTime() > Date.now()
    ? `正在生成视频 · 预计 ${time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 好`
    : '正在生成视频';
}

export function QuickVideoJobLink({ job, from, className }: { job: QcSourceVideoJob; from: 'web-pages' | 'knowledge'; className?: string }) {
  return <Link className={cn('inline-flex items-center gap-1.5 rounded-md bg-[var(--panel-solid)] px-2 py-1 text-xs text-token-primary', className)}
    to={`/quick-creation-agent?run=${encodeURIComponent(job.runId)}&from=${from}`} onClick={event => event.stopPropagation()}>
    {job.status === 'running' && <MapSpinner size={12} />}{quickVideoJobLabel(job)}
  </Link>;
}

/**
 * 这个网页或条目是从涌现的一条方向做出来的：任务、读者和依据都在，直接去带着交代的那一页，
 * 不在这里再做一支没有要求的。别的来源照旧在这个弹窗里开始。
 */
function useEmergenceSource({ kind, id }: QcSourceIdentity, onEmergence?: (path: string) => void) {
  const open = useRef(onEmergence);
  open.current = onEmergence;
  const watching = Boolean(onEmergence);
  useEffect(() => {
    if (!watching) return;
    let alive = true;
    void (kind === 'site' ? getEmergenceHandoffBySite(id) : getEmergenceHandoffByEntry(id)).then(async result => {
      if (!alive || !result.success || !result.data || result.data.work.kind === 'video') return;
      const path = await videoPath(result.data.work.nodeId);
      if (alive && path) open.current?.(path);
    });
    return () => { alive = false; };
  }, [kind, id, watching]);
}

export function QuickVideoLauncher({ source, onClose, onStarted, onEmergence }: {
  source: QcSourceIdentity; onClose: () => void; onStarted: () => void;
  /** 来源是从涌现做出来的：带着交代去那一页开始 */ onEmergence?: (path: string) => void;
}) {
  const [defaults, setDefaults] = useState<QcSourceDefaults>();
  const [template, setTemplate] = useState('');
  const [catalog, setCatalog] = useState<{ items: QcTemplate[]; categories: QcTemplateCategory[] }>();
  const [draftStyle, setDraftStyle] = useState<string>();
  const [catalogError, setCatalogError] = useState(false);
  const [catalogReload, setCatalogReload] = useState(0);
  const [narrationOptions, setNarrationOptions] = useState<QcNarrationOptions | null>();
  const [narration, setNarration] = useState<QcNarrationChoice>();
  const [voiceError, setVoiceError] = useState<{ reason?: string }>();
  const [voiceUpdated, setVoiceUpdated] = useState(false);
  const [voiceReload, setVoiceReload] = useState(0);
  const [duration, setDuration] = useState<DurationChoice>('auto');
  const [trialOverride, setTrialOverride] = useState<boolean>();
  const [aspect, setAspect] = useState<QcAspect>('landscape');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const attempt = useRef<{ payload: string; id: string }>();
  useEmergenceSource(source, onEmergence);
  const { kind, id, storeId } = source;
  const trial = trialOverride ?? (duration === 'auto' ? defaults?.estimate.trialDefault ?? false : duration >= 180);
  useEffect(() => {
    const controller = new AbortController();
    void getQuickCreationSourceDefaults({ kind, id, storeId }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result.success) { setError(result.error.message || '未能读取来源正文'); return; }
      setDefaults(result.data);
      setTemplate(result.data.styles[0]?.templateId ?? '');
      setAspect(result.data.aspect);
    });
    return () => controller.abort();
  }, [kind, id, storeId, reload]);

  useEffect(() => {
    const controller = new AbortController();
    void listQuickCreationTemplates(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.success) setCatalog(result.data);
      else setCatalogError(true);
    });
    return () => controller.abort();
  }, [catalogReload]);

  useEffect(() => {
    const controller = new AbortController();
    void getQuickCreationNarration(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result.success) { setVoiceError({ reason: narrationIssue(result.error) }); return; }
      const options = result.data.options;
      setNarrationOptions(options);
      setNarration(current => {
        if (!options) return undefined;
        const available = current && (options.profiles ?? [options]).some(profile => profile.profileId === current.profileId
          && profile.voices.some(voice => voice.id === current.voiceId));
        return available ? refreshNarrationChoice(options, current) : defaultNarration(options);
      });
    }).catch(() => { if (!controller.signal.aborted) setVoiceError({}); });
    return () => controller.abort();
  }, [voiceReload]);

  const styleFilter = useStyleFilter(catalog?.items ?? [], catalog?.categories ?? []);
  const selectedStyle = catalog?.items.find(item => item.id === template)
    ?? defaults?.styles.find(item => item.templateId === template);

  const voicePending = narrationOptions === undefined && !voiceError;
  const reloadVoiceOptions = () => {
    setNarrationOptions(undefined);
    setVoiceError(undefined);
    setVoiceReload(value => value + 1);
  };

  const start = async () => {
    if (!defaults || !template || voicePending || voiceError?.reason || busy) return;
    const selectedNarration = narrationOptions ? narration : undefined;
    setVoiceUpdated(false);
    const key = JSON.stringify([defaults.contentHash, template, duration, trial, aspect, selectedNarration]);
    const idempotencyKey = attempt.current?.payload === key ? attempt.current.id : crypto.randomUUID();
    attempt.current = { payload: key, id: idempotencyKey };
    setBusy(true);
    setError('');
    try {
      const result = await createQuickCreationRun({
        kind: 'video', templateId: template, ask: '', attachmentIds: [], duration, trial, aspect, narration: selectedNarration,
        source: { kind, id, storeId, contentHash: defaults.contentHash },
      }, undefined, idempotencyKey);
      if (!result.success) {
        if (result.error.code === 'PROFILE_CHANGED') {
          setVoiceUpdated(true);
          reloadVoiceOptions();
        } else setError(result.error.message || '暂时没有开始生成');
        return;
      }
      onStarted();
    } catch {
      setError('暂时没有收到开工回执，请重试确认');
    } finally { setBusy(false); }
  };

  const choosingStyle = draftStyle !== undefined;
  const draft = catalog?.items.find(item => item.id === draftStyle);

  return <ResponsiveDialog open onOpenChange={open => {
    if (open || busy) return;
    if (choosingStyle) setDraftStyle(undefined);
    else onClose();
  }}
    title={choosingStyle ? catalog ? `全部 ${catalog.items.length} 种风格` : '全部风格' : '生成视频'}
    maxWidth={900}
    contentStyle={{ maxHeight: 'calc(100dvh - 32px)' }}
    description={!choosingStyle && defaults ? `${defaults.source.title} · 约 ${defaults.chars.toLocaleString('zh-CN')} 字` : undefined}
    actions={choosingStyle ? <>
      <span role="status" className="mr-auto min-w-0 truncate text-xs text-token-secondary">
        {draft ? `已勾选 ${draft.name}` : '请选择风格'}
      </span>
      <Button type="button" variant="ghost" className="shrink-0 max-md:min-h-11" onClick={() => setDraftStyle(undefined)}>取消</Button>
      <Button type="button" variant="primary" className="shrink-0 max-md:min-h-11" disabled={!draft} onClick={() => {
        if (!draft) return;
        setTemplate(draft.id);
        setDraftStyle(undefined);
      }}>确定风格</Button>
    </> : <Button type="button" variant="primary" className="max-md:min-h-11"
      disabled={busy || !defaults || !template || voicePending || !!voiceError?.reason} onClick={() => void start()}>
      {busy ? '正在提交' : voiceError && !voiceError.reason ? '按系统配音生成' : '开始生成'}
    </Button>}
    content={<div className="qc-scope space-y-4">
      {choosingStyle ? catalog ? (
        <div className="flex h-[min(26rem,50dvh)] min-h-0 flex-col pt-2">
          <CompactStyleBrowser filter={styleFilter} templates={catalog.items} categories={catalog.categories} selectedId={draftStyle}
            searchId="qc-source-style-search" onSelect={setDraftStyle} />
        </div>
      ) : catalogError ? <p role="alert" className="flex items-center gap-2 text-xs text-token-secondary">
        全部风格暂时没读到。<Button type="button" variant="ghost" size="sm"
          onClick={() => { setCatalogError(false); setCatalogReload(value => value + 1); }}>重试</Button>
      </p> : <p role="status" className="text-xs text-token-muted">正在读取风格库</p> : defaults ? (
        <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <section aria-label="视频风格" className="min-w-0 space-y-3 pt-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">推荐风格</span>
              <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => {
                styleFilter.setQuery('');
                styleFilter.setCategory('all');
                setDraftStyle(template);
              }}>
                {catalog ? `全部 ${catalog.items.length} 种风格` : '全部风格'}
              </Button>
            </div>
            <div role="radiogroup" aria-label="推荐风格" className="grid grid-cols-3 gap-2">
              {defaults.styles.map(style => <button type="button" role="radio" aria-checked={template === style.templateId}
                key={style.templateId} disabled={busy} onClick={() => setTemplate(style.templateId)}
                className={cn('min-w-0 overflow-hidden rounded-xl border p-2 text-left text-sm',
                  template === style.templateId ? 'border-[var(--accent-primary)]' : 'border-token-subtle')}>
                <img alt="" className="aspect-video w-full rounded-md object-cover" src={style.posterUrl} />
                <span className="mt-2 block font-medium">{style.name}</span>
                <span className="block text-xs text-token-secondary">{style.reason}</span>
              </button>)}
            </div>
            {selectedStyle && <p role="status" className="m-0 text-xs text-token-secondary">当前风格 · {selectedStyle.name}</p>}
          </section>
          <section aria-label="生成设置" className="min-w-0 space-y-4 border-t border-token-subtle pt-4 md:border-l md:border-t-0 md:pl-5 md:pt-1">
            <DurationOptions compact value={duration} estimate={duration === 'auto' ? defaults.estimate : undefined} onChange={setDuration} />
            <AspectOptions value={aspect} onChange={setAspect} disabled={busy} />
            {narrationOptions && narration
              ? <NarrationSettings options={narrationOptions} value={narration} onChange={setNarration} disabled={busy} />
              : voiceError ? <p role="alert" className="flex items-center gap-2 text-xs text-token-secondary">
                {voiceError.reason || '配音选项暂时没读到，可重试或按系统配音生成。'}<Button type="button" size="sm" variant="ghost"
                  onClick={reloadVoiceOptions}>重试</Button>
              </p> : narrationOptions === null ? <XiaoheSamples />
                : <p role="status" className="m-0 text-xs text-token-muted">正在读取配音选项</p>}
            {voiceUpdated && narrationOptions !== undefined && <p role="status" className="m-0 text-xs text-token-secondary">音色配置已更新，请确认配音后再生成。</p>}
            <TrialToggle on={trial} onChange={setTrialOverride} estimate={duration === 'auto' ? defaults.estimate : undefined} />
          </section>
        </div>
      ) : !error && <div role="status" className="flex items-center gap-2 text-sm"><MapSpinner size={16} />正在读取来源正文</div>}
      {!choosingStyle && error && <div role="alert" className="flex items-center gap-2 text-sm text-token-secondary">{error}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setError(''); setDefaults(undefined); setReload(value => value + 1); }}>重新读取来源</Button>
      </div>}
    </div>}
  />;
}
