/* 原型运行环境（只用于原型，不进源码差异）。
 * CDS 预览容器是不透明源：访问 localStorage / sessionStorage 会抛错、不能发网络请求。
 * 这里先装内存存储，再把 fetch 换成演示数据路由，然后才加载正式代码。 */
import type { QcAttachment, QcRun, QcScene } from '@/pages/quick-creation-agent/types';
/* 演示成片：由 tools/make-demo-film.mjs 用模板画面渲染、带示意音轨的 WebM，构建时内嵌为 data: 地址 */
import filmUrl from './assets/demo-film.webm';
import { briefContext, briefMessage, briefScript } from './briefEngine';
import { estimate, scenesFor } from './estimate';
import { assets, attachmentQueue, fixedRuns, queueAt, sampleDoc, scenes, stagesAt, templateCategories, templateSource, templates, webKeyPoints, webSections, works } from './fixtures';

class MemStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
for (const k of ['localStorage', 'sessionStorage']) {
  try { Object.defineProperty(window, k, { value: new MemStorage(), configurable: true }); } catch { /* 已可用 */ }
}

/* 场景：浏览器不能在本机合成视频（演示「请服务器导出」兜底）。地址里带 export=unsupported 时去掉 WebCodecs */
if (/[?&]export=unsupported/.test(location.hash + location.search)) {
  try { Object.defineProperty(window, 'VideoEncoder', { value: undefined, configurable: true }); } catch { /* 只读时忽略 */ }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (data: unknown) => json({ success: true, data, error: null });
const fail = (message: string, code = 'UPSTREAM_UNAVAILABLE') => json({ success: false, data: null, error: { code, message } });

/* ---------- 运行中的任务：按提交后的秒数推进 ---------- */
type Live = { kind: 'video' | 'web'; startedAt: number; title: string; templateId: string; ask: string; attachments: QcAttachment[]; fromStage?: number; targetSec?: number;
  /* 试看：making → ready（暂停等确认）→ approved（从断点接着做） */
  trial?: 'making' | 'ready' | 'approved'; approvedAt?: number;
  /* 试看时换过的配音；revoiceUntil 之前算「正在换」 */
  voice?: string; revoiceTo?: string; revoiceUntil?: number };
const live = new Map<string, Live>();
const publishTries = new Map<string, number>();
/* 生成中补的要求（按任务编号存） */
const runNotes = new Map<string, NonNullable<QcRun['notes']>>();
/* 换过的封面（按任务编号存）；没换过就是封面幕的第 0 秒 */
const runCovers = new Map<string, number>();
/* 恢复：只重做没完成的部分。keep 是保留下来的幕（索引 → 状态），重做的幕按时间推进 */
type Recovery = { kind: 'scene' | 'requeue' | 'step'; startedAt: number; base: QcRun; keep: Map<number, QcScene['status']>; redo: number[] };
const recovering = new Map<string, Recovery>();
const createdAttachments = new Map<string, QcAttachment>();
const publishedAt = new Map<string, string>();

/* 视频：排队 0–8 秒 → 分镜 8–16 → 配音 16–26 → 合成 26–31 → 已生成 */
const VIDEO_STEPS = [8, 16, 26, 31];
const WEB_STEPS = [6, 11, 16, 22];

const VOICES = ['女声 · 稍快', '女声 · 平稳', '男声 · 沉稳', '男声 · 轻快'];
/* 固定任务的换配音（演示用） */
const fixedVoice = new Map<string, { voice: string; until: number }>();
const revoiceState = (voice: string | undefined, to: string | undefined, until: number | undefined) => {
  const busy = !!to && !!until && Date.now() < until;
  return { voice: busy ? voice ?? VOICES[0] : to ?? voice ?? VOICES[0], revoicing: busy ? { voice: to!, etaSec: Math.max(1, Math.round(((until! - Date.now()) / 1000) * 5)) } : undefined };
};

/* 试看在第 12 秒做完（封面和第 1 幕），之后暂停到用户确认 */
const TRIAL_END = 12;

function liveRun(id: string, l: Live): QcRun {
  const raw = (Date.now() - l.startedAt) / 1000;
  const inTrial = !!l.trial && l.trial !== 'approved';
  if (inTrial && raw >= TRIAL_END) l.trial = 'ready';
  const t = inTrial ? Math.min(raw, TRIAL_END) : l.trial === 'approved' && l.approvedAt ? TRIAL_END + (Date.now() - l.approvedAt) / 1000 : raw;
  const steps = l.kind === 'video' ? VIDEO_STEPS : WEB_STEPS;
  let stage = steps.findIndex(s => t < s);
  if (stage < 0) stage = 4;
  if (l.fromStage != null) stage = Math.max(stage, l.fromStage);
  const prev = stage === 0 ? 0 : steps[stage - 1];
  const span = stage < 4 ? steps[stage] - prev : 1;
  const progress = stage < 4 ? Math.min(96, Math.round(((t - prev) / span) * 100)) : undefined;
  const total = steps[3];
  const status = stage === 0 ? 'queued' : stage < 4 ? 'running' : 'done';
  const base: QcRun = {
    id, title: l.title, kind: l.kind, templateId: l.templateId, ask: l.ask, attachments: l.attachments, status,
    ...(l.targetSec ? { targetSec: l.targetSec } : {}),
    stages: stagesAt(l.kind, stage, { progress }), elapsedSec: Math.round(t * SCALE), remainSec: status === 'done' ? undefined : Math.max(60, Math.round((total - t) * SCALE)),
    estimateBasis: '最近 20 次同模板任务的中位数', publish: { status: 'none' }, createdAt: '刚刚', updatedAt: '刚刚',
    queue: stage === 0 ? queueAt(3 - Math.floor(t / 3), Math.round(t * SCALE)) : undefined,
  };
  if (l.kind === 'video' && l.trial) {
    const target = l.targetSec ?? 180;
    const total = scenesFor(target);
    const gen = estimate({ kind: 'video', docs: [], duration: target as 60 }).generateMin;
    const rv = revoiceState(l.voice, l.revoiceTo, l.revoiceUntil);
    if (rv.voice !== l.voice && !rv.revoicing) { l.voice = rv.voice; l.revoiceTo = undefined; }
    const trial = { status: l.trial, scenes: 2, seconds: 28, restScenes: Math.max(1, total - 2), restMin: [Math.round(gen[0] * 0.85), Math.round(gen[1] * 0.85)] as [number, number],
      voiceOptions: VOICES, ...(rv.revoicing && l.trial === 'ready' ? { revoicing: rv.revoicing } : {}) };
    if (l.trial !== 'approved' && stage >= 1) {
      const ready = l.trial === 'ready';
      const stagesT = base.stages.map(s => (s.status === 'running' ? { ...s, detail: ready ? '试看好了：封面和第 1 幕，等你确认' : '先做试看：封面和第 1 幕', progress: ready ? undefined : s.progress } : s));
      return { ...base, stages: stagesT, remainSec: ready ? undefined : Math.max(60, Math.round((TRIAL_END - t) * SCALE)), voice: rv.voice, durationSec: ready ? 28 : 96, trial,
        ...(ready ? { media: { url: filmUrl, mime: 'video/webm' } } : {}),
        scenes: scenes(i => (i < 2 ? (ready || t > 10 ? 'ready' : 'drawing') : 'waiting')) };
    }
    if (l.trial === 'approved') Object.assign(base, { trial });
  }
  if (l.kind === 'video') {
    const drawn = stage < 1 ? 0 : stage === 1 ? Math.min(6, 1 + Math.floor(((t - steps[0]) / (steps[1] - steps[0])) * 6)) : 6;
    const voiced = stage < 2 ? 0 : stage === 2 ? Math.min(6, Math.floor(((t - steps[1]) / (steps[2] - steps[1])) * 6)) : 6;
    return { ...base, voice: l.voice ?? VOICES[0], durationSec: 96, keyPoints: fixedRuns['run-done'].keyPoints,
      scenes: scenes(i => (l.trial === 'approved' && i < 2 ? 'ready' : i < voiced ? 'ready' : stage === 2 && i === voiced ? 'voicing' : i < drawn ? (stage === 1 && i === drawn - 1 ? 'drawing' : 'drawn') : 'waiting')) };
  }
  return { ...base, sections: stage >= 1 ? webSections : [], keyPoints: webKeyPoints };
}

/* 成片的可播放包：画面代码约 300 KB，配音按 128 kbps 每分钟约 1 MB；同样时长的 1080p 视频文件每分钟约 60 MB */
const bundleOf = (run: QcRun) => ({ codeUrl: `/bundles/${run.id}/scenes.js`, audioUrl: `/bundles/${run.id}/voice.mp3`, timelineUrl: `/bundles/${run.id}/timeline.json`,
  width: 1920, height: 1080, fps: 24, bytes: Math.round(300_000 + ((run.durationSec ?? 60) / 60) * 1_000_000) });

function withPublish(run: QcRun): QcRun {
  /* 固定的试看任务：补上可换的配音与换配音进度 */
  if (run.trial?.status === 'ready' && !run.trial.voiceOptions) {
    const fv = fixedVoice.get(run.id);
    const rv = revoiceState(run.voice, fv?.voice, fv?.until);
    run = { ...run, voice: rv.voice, trial: { ...run.trial, voiceOptions: VOICES, ...(rv.revoicing ? { revoicing: rv.revoicing } : {}) } };
  }
  const notes = runNotes.get(run.id);
  if (notes?.length) run = { ...run, notes };
  if (run.kind === 'video' && run.scenes?.length) {
    const picked = runCovers.get(run.id);
    const sc = run.scenes.find(x => x.index === picked) ?? run.scenes.find(x => x.role === 'cover') ?? run.scenes[0];
    run = { ...run, cover: { sceneIndex: sc.index, atSec: sc.startSec + (sc.role === 'cover' ? 0 : 3) } };
  }
  const at = publishedAt.get(run.id);
  const withMedia = run.kind === 'video' && run.status === 'done' ? { ...run, media: { url: filmUrl, mime: 'video/webm' }, bundle: bundleOf(run) }
    /* 试看好了：右边先播试看的两幕 */
    : run.kind === 'video' && run.trial?.status === 'ready' && !run.media ? { ...run, media: { url: filmUrl, mime: 'video/webm' } } : run;
  return at ? { ...withMedia, publish: { status: 'done', siteId: `site-${run.id}`, siteTitle: run.title, at } } : withMedia;
}

/* 演示时间压缩：原型里 1 秒按真实的 75 秒显示，一次约 32 秒的演示对应约 40 分钟的出片 */
const SCALE = 75;

/* 恢复中的任务（演示时间压缩）：单幕重做约 1.6 秒；超时后重新排队约 2 秒，再从未画完的幕继续 */
function recoveryRun(rec: Recovery): QcRun {
  const t = (Date.now() - rec.startedAt) / 1000;
  const { base, keep, redo } = rec;
  const sceneOf = (status: (i: number) => QcScene['status']) => (base.scenes ?? []).map((sc, i) => ({ ...sc, status: keep.has(i) ? keep.get(i)! : status(i) }));
  const common = { failure: undefined, elapsedSec: base.elapsedSec + Math.round(t * SCALE), estimateBasis: '只重做没完成的部分', publish: base.publish };
  if (rec.kind === 'scene') {
    if (t < 0.8) return { ...base, ...common, status: 'running', stages: stagesAt('video', 2, { progress: Math.round((t / 0.8) * 100) }), remainSec: Math.round((1.6 - t) * SCALE), scenes: sceneOf(() => 'voicing') };
    if (t < 1.6) return { ...base, ...common, status: 'running', stages: stagesAt('video', 3, { progress: Math.round(((t - 0.8) / 0.8) * 100) }), remainSec: Math.round((1.6 - t) * SCALE), scenes: sceneOf(() => 'ready').map(sc => ({ ...sc, status: 'ready' })) };
    return { ...base, ...common, status: 'done', stages: stagesAt('video', 4), remainSec: undefined, durationSec: 96, scenes: sceneOf(() => 'ready').map(sc => ({ ...sc, status: 'ready' })) };
  }
  const q = rec.kind === 'requeue' ? 2 : 0;
  if (t < q) return { ...base, ...common, status: 'queued', queue: queueAt(2, Math.round(t * SCALE)), stages: stagesAt('video', 0), remainSec: 42 * 60, scenes: sceneOf(() => 'waiting') };
  const u = t - q;
  if (u < 4) {
    const drawnNow = Math.floor((u / 4) * redo.length);
    return { ...base, ...common, status: 'running', stages: stagesAt('video', 1, { progress: Math.round((u / 4) * 100) }), remainSec: Math.round((11 - u) * SCALE),
      scenes: sceneOf(i => { const k = redo.indexOf(i); return k < drawnNow ? 'drawn' : k === drawnNow ? 'drawing' : 'waiting'; }) };
  }
  if (u < 8) {
    const voiced = Math.floor(((u - 4) / 4) * 6);
    return { ...base, ...common, status: 'running', stages: stagesAt('video', 2, { progress: Math.round(((u - 4) / 4) * 100) }), remainSec: Math.round((11 - u) * SCALE),
      scenes: (base.scenes ?? []).map((sc, i) => ({ ...sc, status: i < voiced ? 'ready' : i === voiced ? 'voicing' : 'drawn' })) };
  }
  const done = u >= 11;
  return { ...base, ...common, status: done ? 'done' : 'running', stages: stagesAt('video', done ? 4 : 3, { progress: Math.round(((u - 8) / 3) * 100) }), remainSec: done ? undefined : Math.round((11 - u) * SCALE), durationSec: 96,
    scenes: (base.scenes ?? []).map(sc => ({ ...sc, status: 'ready' })) };
}

function getRun(id: string): QcRun | undefined {
  const rec = recovering.get(id);
  if (rec) return withPublish(recoveryRun(rec));
  const l = live.get(id);
  if (l) return withPublish(liveRun(id, l));
  /* 产物对应的任务：按产物的标题、风格与发布状态，从同类成品演示任务派生 */
  const a = id.startsWith('asset-') ? assets.find(x => x.runId === id) : undefined;
  if (a) {
    const base = fixedRuns[a.kind === 'web' ? 'run-web-done' : 'run-done'];
    return withPublish({ ...base, id, title: a.title, kind: a.kind, templateId: a.templateId, ...(a.durationSec ? { durationSec: a.durationSec } : {}),
      publish: a.publishStatus === 'done' ? { status: 'done', siteId: a.siteId, siteTitle: a.title, at: a.updatedAt } : { status: 'none' } });
  }
  const f = fixedRuns[id];
  return f ? withPublish(f) : undefined;
}

let kbCursor = 0;
let seq = 0;

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://proto.local');
  const method = (init?.method ?? 'GET').toUpperCase();
  const path = url.pathname;
  const body = typeof init?.body === 'string' ? JSON.parse(init.body || '{}') : {};
  await new Promise(r => setTimeout(r, 80));

  /* 外壳自身的接口：给出与服务端同形的空数据 */
  if (/user-preferences\/?$/.test(path)) return ok({ navOrder: [], navHidden: [], defaultNavOrder: [], defaultNavHidden: [] });
  if (!path.startsWith('/api/quick-creation')) return ok(null);
  if (path.endsWith('/templates')) return ok({ items: templates, categories: templateCategories, source: templateSource });
  if (path.endsWith('/brief/messages') && method === 'POST') { await new Promise(r => setTimeout(r, 120)); return ok(briefMessage(body)); }
  if (path.endsWith('/brief/context') && method === 'POST') return ok(briefContext(body));
  const scriptMatch = path.match(/\/brief\/([^/]+)\/script$/);
  if (scriptMatch && method === 'POST') {
    await new Promise(r => setTimeout(r, 160));
    const v = briefScript(decodeURIComponent(scriptMatch[1]), body.context, body.adjust);
    return v ? ok(v) : fail('这次对话已失效，请重新开始', 'NOT_FOUND');
  }
  if (path.endsWith('/estimate') && method === 'POST') {
    const docs = [sampleDoc, ...attachmentQueue, ...createdAttachments.values()].filter(a => (body.attachmentIds ?? []).includes(a.id) && a.kind !== 'image' && a.status === 'ready');
    return ok(estimate({ kind: body.kind, docs, duration: body.duration ?? 'auto' }));
  }
  const coverMatch = path.match(/\/runs\/([^/]+)\/cover$/);
  if (coverMatch && method === 'POST') {
    const id = coverMatch[1];
    const r = getRun(id);
    if (!r?.scenes?.some(sc => sc.index === body.sceneIndex && sc.status === 'ready')) return fail('这一幕还没做好，做好后才能当封面', 'INVALID');
    runCovers.set(id, body.sceneIndex);
    return ok(getRun(id));
  }
  const noteMatch = path.match(/\/runs\/([^/]+)\/notes$/);
  if (noteMatch && method === 'POST') {
    const id = noteMatch[1];
    const r = getRun(id);
    if (!r) return fail('这个任务找不到了', 'NOT_FOUND');
    const text = String(body.text ?? '').trim();
    if (!text) return fail('先写一句要改什么', 'INVALID');
    /* 判断能用在哪里：排队中整支都照做；生成中只用在还没配好音的幕；做完了不在这里改 */
    const scenesAll = r.scenes ?? [];
    const pending = scenesAll.filter(sc => sc.status !== 'ready').map(sc => sc.index);
    const done = scenesAll.filter(sc => sc.status === 'ready').map(sc => sc.index);
    const span = (xs: number[]) => (xs.length > 1 ? `第 ${xs[0]}–${xs[xs.length - 1]} 幕` : `第 ${xs[0]} 幕`);
    const reply = r.status === 'queued' ? '收到。还没开始，整支都会照这个做。'
      : r.kind === 'web' ? '收到，会用在还没写好的几节上；写好的不重写。'
      : pending.length === 0 ? '这一支的每一幕都做好了，正在合成。想改的话，做完后在成片上改，只重做改到的幕。'
      : `收到，会用在${span(pending)}${done.length ? `；${span(done)}已经做好，不重做。做完后还想改，可以在成片上只改那几幕` : ''}。`;
    const list = runNotes.get(id) ?? [];
    list.push({ id: `note-${list.length + 1}`, text, at: '刚刚', reply, ...(r.status === 'queued' ? {} : { appliesTo: pending }) });
    runNotes.set(id, list);
    return ok(getRun(id));
  }
  const trialApprove = path.match(/\/runs\/([^/]+)\/trial\/approve$/);
  if (trialApprove && method === 'POST') {
    const id = trialApprove[1];
    const l = live.get(id);
    if (l && l.trial === 'ready') { l.trial = 'approved'; l.approvedAt = Date.now(); return ok(getRun(id)); }
    /* 演示用的固定任务：确认后变成运行中的任务，从试看的断点接着做 */
    const f = fixedRuns[id];
    if (f?.trial?.status === 'ready') {
      live.set(id, { kind: f.kind, startedAt: Date.now() - TRIAL_END * 1000, title: f.title, templateId: f.templateId, ask: f.ask, attachments: f.attachments, targetSec: f.targetSec, trial: 'approved', approvedAt: Date.now() });
      return ok(getRun(id));
    }
    return fail('这个任务现在不在等试看确认', 'NOT_FOUND');
  }
  const trialVoice = path.match(/\/runs\/([^/]+)\/trial\/voice$/);
  if (trialVoice && method === 'POST') {
    const id = trialVoice[1];
    const voice = String((body as { voice?: string }).voice ?? '');
    if (!VOICES.includes(voice)) return fail('没有这个配音', 'INVALID_ARGUMENT');
    const l = live.get(id);
    if (l && l.trial === 'ready') { l.revoiceTo = voice; l.revoiceUntil = Date.now() + 4000; return ok(getRun(id)); }
    if (fixedRuns[id]?.trial?.status === 'ready') { fixedVoice.set(id, { voice, until: Date.now() + 4000 }); return ok(getRun(id)); }
    return fail('这个任务现在不在等试看确认', 'NOT_FOUND');
  }
  const serverExport = path.match(/\/runs\/([^/]+)\/server-export$/);
  if (serverExport && method === 'POST') return ok({ position: 2, etaMin: 12 });
  if (path.endsWith('/assets')) {
    /* 团队视图按时间混排（演示数据里同事的成品更新），我的视图只列自己的 */
    const mine = assets.filter(a => a.mine), others = assets.filter(a => !a.mine);
    const items = url.searchParams.get('scope') !== 'team' ? mine
      : Array.from({ length: Math.max(mine.length, others.length) }, (_, i) => [others[i], mine[i]]).flat().filter((a): a is typeof assets[number] => Boolean(a));
    return ok({ items, total: items.length });
  }
  if (path.endsWith('/works')) {
    const mine = [...live.entries()].reverse().map(([id, l]) => {
      const r = getRun(id)!;
      return { runId: id, title: l.title, kind: l.kind, templateId: l.templateId, status: r.status, publishStatus: r.publish.status, summary: r.status === 'done' ? '刚刚完成' : r.stages.find(s => s.status === 'running')?.label ?? '排队中', updatedAt: '刚刚' };
    });
    return ok({ items: [...mine, ...works], total: mine.length + works.length });
  }
  if (path.endsWith('/attachments/knowledge')) {
    if (body.entryId === 'sample-review-habits') return ok(sampleDoc);
    const next = attachmentQueue[kbCursor % attachmentQueue.length];
    kbCursor += 1;
    return ok(next);
  }
  if (path.endsWith('/attachments/text') && method === 'POST') {
    seq += 1;
    const text = String(body.text ?? '');
    const item: QcAttachment = { id: `att-text-${seq}`, kind: 'doc', name: String(body.name || '粘贴的正文.md'), meta: `粘贴的正文 · ${text.length.toLocaleString('zh-CN')} 字`, status: 'ready', chars: text.length, excerpt: text.slice(0, 4000) };
    createdAttachments.set(item.id, item);
    return ok(item);
  }
  const reread = path.match(/\/attachments\/([^/]+)\/read$/);
  if (reread) {
    const item = attachmentQueue.find(a => a.id === reread[1]);
    return item ? ok({ ...item, status: 'ready', chars: 1120, error: undefined, excerpt: '评审会议纪要：目标与边界已确认，验收标准待补。' }) : fail('没有找到这个附件', 'NOT_FOUND');
  }
  if (path.endsWith('/attachments') && method === 'POST') {
    seq += 1;
    const file = init?.body instanceof FormData ? init.body.get('file') : null;
    if (!(file instanceof File)) return fail('没有收到文件，请重新选择', 'INVALID_FORMAT');
    const isImage = file.type.startsWith('image/');
    const isText = /\.(md|markdown|txt)$/i.test(file.name) || file.type.startsWith('text/');
    if (!isImage && !isText) return fail('只支持 Markdown、TXT 稿件和图片', 'INVALID_FORMAT');
    const text = isText ? await file.text() : '';
    const size = file.size < 1024 ? `${file.size} B` : `${(file.size / 1024).toFixed(1)} KB`;
    const item: QcAttachment = isImage
      ? { id: `att-upload-${seq}`, kind: 'image', name: file.name, meta: `图片 · ${size}`, status: 'ready', note: '作为画面参考，不读入旁白' }
      : text.trim()
        ? { id: `att-upload-${seq}`, kind: 'doc', name: file.name, meta: `${/\.txt$/i.test(file.name) ? 'TXT' : 'Markdown'} · ${size}`, status: 'ready', chars: text.length, excerpt: text.slice(0, 4000) }
        : { id: `att-upload-${seq}`, kind: 'doc', name: file.name, meta: size, status: 'failed', error: '没读出文字：文件是空的。请换一个文件。' };
    createdAttachments.set(item.id, item);
    return ok(item);
  }
  if (path.endsWith('/runs') && method === 'POST') {
    seq += 1;
    const id = `run-live-${seq}`;
    const atts = [sampleDoc, ...attachmentQueue, ...createdAttachments.values()].filter(a => (body.attachmentIds ?? []).includes(a.id));
    const usedAtts = atts.length || body.briefId ? atts : [sampleDoc];
    const est = estimate({ kind: body.kind, docs: usedAtts.filter(a => a.kind !== 'image' && a.status === 'ready'), duration: body.duration ?? 'auto' });
    live.set(id, { kind: body.kind, startedAt: Date.now(), title: body.title || '未命名', templateId: body.templateId, ask: body.ask ?? '', attachments: usedAtts, targetSec: est.targetSec,
      ...(body.kind === 'video' && body.trial ? { trial: 'making' as const } : {}) });
    return ok(getRun(id));
  }
  const retry = path.match(/\/runs\/([^/]+)\/retry$/);
  if (retry) {
    const f = fixedRuns[retry[1]];
    if (!f || f.status !== 'failed') return fail('这个任务现在不需要恢复', 'NOT_FOUND');
    /* 只重做没完成的部分：已完成的幕原样保留 */
    const keep = new Map<number, QcScene['status']>();
    const redo: number[] = [];
    (f.scenes ?? []).forEach((sc, i) => { if (sc.status === 'ready' || sc.status === 'drawn') keep.set(i, sc.status); else redo.push(i); });
    const kind = body.action === 'requeue' ? 'requeue' : f.failure?.stageKey === 'voice' ? 'scene' : 'step';
    if (body.action === 'skip-unit') { redo.forEach(i => keep.set(i, 'ready')); redo.length = 0; }
    recovering.set(retry[1], { kind, startedAt: Date.now(), base: f, keep, redo });
    return ok(getRun(retry[1]));
  }
  const publish = path.match(/\/runs\/([^/]+)\/publish$/);
  if (publish) {
    const id = publish[1];
    const tries = (publishTries.get(id) ?? 0) + 1;
    publishTries.set(id, tries);
    await new Promise(r => setTimeout(r, 500));
    /* 第一次发布故意失败，用来演示重试；之后成功 */
    if (tries === 1 && id !== 'run-publish-failed') return fail('网页托管这次没有响应（14:21）');
    publishedAt.set(id, '14:23');
    return ok(getRun(id));
  }
  const runMatch = path.match(/\/runs\/([^/]+)$/);
  if (runMatch) {
    const r = getRun(runMatch[1]);
    return r ? ok(r) : fail('没有找到这个任务，可能已被删除', 'NOT_FOUND');
  }
  return ok(null);
};

try { Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true }); } catch { /* 忽略 */ }
export {};
