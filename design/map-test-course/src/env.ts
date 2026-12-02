/* 原型运行环境（只用于原型，不进源码差异）。
 * CDS 预览容器是不透明源：访问 localStorage / sessionStorage 会抛错、不能发网络请求。
 * 这里先装内存存储，再把 fetch 换成模拟服务端：课程进度与跟着做、贴回结果核对、教程草稿的拟大纲 / 逐课生成 / 发布，都按时间推进。 */
import type { AgentRun, Course, LessonGeneration, OutlineLesson, StepCheck, TutorialDraft, TutorialListItem, TutorialSource } from '@/pages/learning-course/types';
import { COURSE_ID, draftSeeds, initialCourse, kbCourse, sourceLibrary, summaryOf, templates } from './fixtures';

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

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (data: unknown) => json({ success: true, data, error: null });
const fail = (message: string, code = 'NOT_FOUND') => json({ success: false, data: null, error: { code, message } });
const MODEL = { model: 'anthropic/claude-sonnet-4.5', platform: 'OpenRouter' };
/* 演示时间压缩：原型里 1 秒按真实 8 秒显示 */
const SCALE = 8;
const now = () => Date.now();
const clockText = () => new Date().toTimeString().slice(0, 5);

/* ---------- 课程 ---------- */
const courses = new Map<string, Course>([[COURSE_ID, initialCourse()], ['kb-team-docs', kbCourse()]]);
const published = new Set<string>([COURSE_ID]);

function stagesAt(defs: [string, string, number][], t: number) {
  let acc = 0; const total = defs.reduce((s, d) => s + d[2], 0);
  const stages = defs.map(([key, label, dur]) => { const start = acc; acc += dur; return { key, label, status: t >= acc ? 'done' as const : t >= start ? 'running' as const : 'waiting' as const }; });
  return { stages, total, progress: Math.min(99, Math.round((t / total) * 100)) };
}
function runAt(id: string, defs: [string, string, number][], t: number, basis: string): AgentRun {
  const { stages, total, progress } = stagesAt(defs, t);
  const done = t >= total;
  return { id, status: done ? 'done' : 'running', stages, progress: done ? 100 : progress, elapsedSec: Math.round(Math.min(t, total) * SCALE), remainSec: done ? undefined : Math.max(5, Math.round((total - t) * SCALE)), estimateBasis: basis, model: MODEL };
}

/* ---------- 贴回结果核对 ---------- */
const checks = new Map<string, { startedAt: number; text: string; expected: string }>();
const CHECK_STAGES: [string, string, number][] = [['read', '读取你贴回的结果', 0.8], ['compare', '对照「做完应该看到」', 1.2], ['verdict', '给出结论', 0.6]];
function checkView(id: string): StepCheck {
  const c = checks.get(id)!;
  const run = runAt(id, CHECK_STAGES, (now() - c.startedAt) / 1000, '最近 50 次核对的中位数');
  if (run.status !== 'done') return { id, run };
  const enough = c.text.trim().length >= 30;
  return { id, run, verdict: enough ? 'pass' : 'needs-work', notes: enough ? `你贴回的内容和预期一致：${c.expected}` : `预期是「${c.expected}」，你贴的内容还太短，看不出来。可以把智能体的完整回复贴进来再核对一次。` };
}

/* ---------- 教程草稿 ---------- */
type DraftState = TutorialDraft & { startedAt: number; frozenAt?: number; failVideo?: Set<string>; createdBy: 'me' };
const drafts = new Map<string, DraftState>();
const OUTLINE_STAGES: [string, string, number][] = [['read', '读取资料', 1], ['plan', '按模板安排课程', 2.4], ['steps', '为每课列出跟着做的步骤', 1.2]];
const partDur = { article: 0.8, steps: 0.6, pdf: 0.5, video: 1.4 } as const;

function genLessons(d: DraftState, t: number): LessonGeneration[] {
  let acc = 0;
  return d.outline.map(l => {
    const parts = (['article', 'steps', 'pdf', 'video'] as const).map(kind => {
      const on = kind === 'pdf' ? d.formats.pdf : kind === 'video' ? d.formats.video : true;
      if (!on) return { kind, status: 'skipped' as const };
      const start = acc; acc += partDur[kind];
      if (kind === 'video' && d.failVideo?.has(l.id) && t >= start) return { kind, status: 'failed' as const, detail: '快速创作这次没有在时限内返回（配音服务 10 分钟无响应）。' };
      return { kind, status: t >= acc ? 'done' as const : t >= start ? 'running' as const : 'waiting' as const };
    });
    const active = parts.filter(p => p.status !== 'skipped');
    const status = active.some(p => p.status === 'failed') ? 'failed' as const : active.every(p => p.status === 'done') ? 'done' as const : active.some(p => p.status === 'running' || p.status === 'done') ? 'running' as const : 'waiting' as const;
    return { lessonId: l.id, title: l.title, status, parts };
  });
}
function genTotal(d: DraftState) { return d.outline.length * (partDur.article + partDur.steps + (d.formats.pdf ? partDur.pdf : 0) + (d.formats.video ? partDur.video : 0)); }

function draftView(d: DraftState): TutorialDraft {
  const t = d.frozenAt ?? (now() - d.startedAt) / 1000;
  if (d.status === 'outlining') {
    const run = runAt(`${d.id}-outline`, OUTLINE_STAGES, t, '最近 30 次拟大纲的中位数');
    if (run.status === 'done') { d.status = 'outline'; return draftView(d); }
    const shown = Math.min(d.outline.length, Math.floor(Math.max(0, t - 1) / 0.8));
    return { ...strip(d), run, outline: d.outline.slice(0, shown) };
  }
  if (d.status === 'generating') {
    const lessons = genLessons(d, t);
    const total = genTotal(d);
    const run = runAt(`${d.id}-gen`, [['gen', `逐课生成（${lessons.filter(l => l.status === 'done').length}/${lessons.length} 课完成）`, total]], t, d.formats.video ? '视频按快速创作最近 20 次中位数，其余按最近 30 次生成的中位数' : '最近 30 次生成的中位数');
    run.stages = [
      { key: 'gen', label: `逐课生成，已完成 ${lessons.filter(l => l.status === 'done').length}/${lessons.length} 课`, status: lessons.some(l => l.status === 'failed') && lessons.every(l => l.status === 'done' || l.status === 'failed') ? 'failed' : run.status === 'done' ? 'done' : 'running' },
    ];
    const finished = lessons.every(l => l.status === 'done' || l.status === 'failed');
    if (finished && !lessons.some(l => l.status === 'failed') && !d.frozenAt) { d.status = 'ready'; d.lessons = lessons; d.courseId ??= 'kb-team-docs'; return draftView(d); }
    if (finished) return { ...strip(d), status: 'ready', lessons };
    return { ...strip(d), run, lessons };
  }
  return strip(d);
}
function strip(d: DraftState): TutorialDraft {
  const { startedAt: _s, frozenAt: _f, failVideo: _v, createdBy: _c, ...rest } = d;
  if ((d.status === 'ready' || d.status === 'published') && !rest.lessons) rest.lessons = genLessons(d, 9999);
  return rest;
}
function seed(id: string, title: string, templateId: string, status: DraftState['status'], outline: OutlineLesson[], patch: Partial<DraftState> = {}) {
  const tpl = templates.find(x => x.id === templateId)!;
  drafts.set(id, { id, title, templateId, templateName: tpl.name, sources: [sourceLibrary.sample], formats: { pdf: true, video: false }, status, outline, startedAt: now(), createdBy: 'me', ...patch });
}
seed('draft-test', '自动化测试实践', 'tpl-practice', 'published', draftSeeds.testOutline, { courseId: COURSE_ID, formats: { pdf: true, video: true }, publishedAt: '11 月 27 日', stats: { learners: 12, finished: 5, stuckAt: '第 2 课第 2 步', lessonFinished: [11, 6, 6, 5, 5] } });
seed('draft-onboard', '新同事用 MAP 知识库整理团队文档', 'tpl-onboarding', 'ready', draftSeeds.kbOutline, { courseId: 'kb-team-docs' });
seed('draft-ticket', '客服工单处理入门', 'tpl-onboarding', 'generating', draftSeeds.ticketOutline, { formats: { pdf: true, video: true }, frozenAt: 4.2, failVideo: new Set(['tk1']), sources: [sourceLibrary.knowledge] });
seed('draft-weekly', '用周报智能体写周报', 'tpl-practice', 'outline', draftSeeds.weeklyOutline);
seed('draft-defect', '提交一条好缺陷', 'tpl-training', 'outlining', draftSeeds.defectOutline, { frozenAt: 2.2 });

function listItem(d: DraftState): TutorialListItem {
  const v = draftView(d);
  const doneLessons = (v.lessons ?? []).filter(l => l.status === 'done').length;
  return { id: d.id, draftId: d.id, title: d.title, templateName: d.templateName, templateId: d.templateId, status: v.status, lessonCount: d.outline.length, updatedAt: d.status === 'published' ? d.publishedAt ?? '今天' : '今天', courseId: d.courseId, stats: d.stats, generating: v.status === 'generating' ? { done: doneLessons, total: d.outline.length } : undefined };
}

/* ---------- 资料 ---------- */
let seq = 0;
const sources = new Map<string, TutorialSource>();

/* ---------- 学习中心原有的短教程进度（与 /api/daily-tips/progress 同形） ---------- */
const tutorialProgress = {
  total: 6, learned: 2, xp: 120, level: 2, levelName: '熟手', xpToNext: 80, levelFloorXp: 100, nextLevelXp: 200,
  items: [
    { tipId: 't1', sourceId: 'webpages-page-guide', title: '网页托管：发布一个页面', body: '上传、预览、分享三步走完', category: 'onboarding', steps: 14, learned: true, xpReward: 20, difficulty: 'basic', actionUrl: '/web-pages', version: 1 },
    { tipId: 't2', sourceId: 'defect-page-guide', title: '缺陷管理：提交第一条缺陷', body: '浏览 → 打开提交面板 → 填写 → 提交', category: 'onboarding', steps: 8, learned: true, xpReward: 20, difficulty: 'basic', actionUrl: '/defect-agent', version: 1 },
    { tipId: 't3', sourceId: 'pr-review-page-guide', title: 'PR 审查：看懂一份审查报告', body: '四步看完结论、证据和建议', category: 'onboarding', steps: 4, learned: false, xpReward: 20, difficulty: 'basic', actionUrl: '/pr-review', version: 1 },
    { tipId: 't4', sourceId: 'workflow-page-guide', title: '工作流：串起两个智能体', body: '拖入胶囊、连线、试运行', category: 'onboarding', steps: 4, learned: false, xpReward: 30, difficulty: 'advanced', actionUrl: '/workflow-agent', version: 1 },
  ],
};

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://proto.local');
  const method = (init?.method ?? 'GET').toUpperCase();
  const path = url.pathname;
  const body = typeof init?.body === 'string' ? JSON.parse(init.body || '{}') : {};
  await new Promise(r => setTimeout(r, 90));

  if (/user-preferences\/?$/.test(path)) return ok({ navOrder: [], navHidden: [], defaultNavOrder: [], defaultNavHidden: [] });
  if (path.endsWith('/daily-tips/progress')) return ok(tutorialProgress);
  if (path.endsWith('/daily-tips/visible')) return ok({ items: [] });

  /* ----- 学员侧 ----- */
  if (path === '/api/learning/courses') return ok({ items: [...published].map(id => summaryOf(courses.get(id)!)) });
  let m = path.match(/^\/api\/learning\/courses\/([^/]+)\/lessons\/([^/]+)\/fields$/);
  if (m && method === 'PUT') {
    const lesson = courses.get(m[1])?.lessons.find(l => l.id === m![2]);
    if (!lesson) return fail('没有找到这一课');
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries((body.fields ?? {}) as Record<string, unknown>)) if (typeof v === 'string' && k.length <= 40) clean[k] = v.slice(0, 4000);
    lesson.fields = { ...(lesson.fields ?? {}), ...clean };
    return ok({ fields: lesson.fields });
  }
  m = path.match(/^\/api\/learning\/courses\/([^/]+)\/lessons\/([^/]+)\/progress$/);
  if (m && method === 'PUT') {
    const lesson = courses.get(m[1])?.lessons.find(l => l.id === m![2]);
    if (!lesson) return fail('没有找到这一课');
    if (body.media === 'video' && lesson.media.video && typeof body.positionSec === 'number') lesson.media.video.resumeAtSec = body.positionSec;
    if (body.media === 'pdf' && lesson.media.pdf && body.page) lesson.media.pdf.lastPage = body.page;
    return ok({ status: lesson.status === 'done' ? 'done' : 'current' });
  }
  m = path.match(/^\/api\/learning\/courses\/([^/]+)\/lessons\/([^/]+)\/steps\/([^/]+)\/checks$/);
  if (m && method === 'POST') {
    const step = courses.get(m[1])?.lessons.find(l => l.id === m![2])?.steps.find(s => s.id === m![3]);
    if (!step) return fail('没有找到这一步');
    seq += 1; const id = `chk-${seq}`;
    checks.set(id, { startedAt: now(), text: String(body.result ?? ''), expected: step.expected });
    return ok(checkView(id));
  }
  m = path.match(/^\/api\/learning\/step-checks\/([^/]+)$/);
  if (m) return checks.has(m[1]) ? ok(checkView(m[1])) : fail('没有找到这次核对');
  m = path.match(/^\/api\/learning\/courses\/([^/]+)\/lessons\/([^/]+)\/steps\/([^/]+)$/);
  if (m && method === 'PUT') {
    const course = courses.get(m[1]); const lesson = course?.lessons.find(l => l.id === m![2]);
    if (!course || !lesson || !lesson.steps.some(s => s.id === m![3])) return fail('没有找到这一步');
    lesson.stepsDone = body.done ? [...new Set([...lesson.stepsDone, m[3]])] : lesson.stepsDone.filter(x => x !== m![3]);
    if (lesson.stepsDone.length === lesson.steps.length) {
      lesson.status = 'done';
      const next = course.lessons.find(l => l.status === 'todo');
      if (next && !course.lessons.some(l => l.status === 'current')) next.status = 'current';
    } else if (lesson.status === 'done') lesson.status = 'current';
    return ok({ stepsDone: lesson.stepsDone, lessonStatus: lesson.status === 'done' ? 'done' : 'current' });
  }
  m = path.match(/^\/api\/learning\/courses\/([^/]+)$/);
  if (m) return courses.has(m[1]) ? ok(courses.get(m[1])) : fail('没有找到这门课程');

  /* ----- 作者侧 ----- */
  if (path === '/api/tutorial-agent/templates') return ok({ items: templates });
  if (path === '/api/tutorial-agent/tutorials') {
    return ok({ mine: [...drafts.values()].reverse().map(listItem), learnable: [...published].map(id => { const c = courses.get(id)!; return { id, courseId: id, title: c.title, templateName: c.origin?.template ?? '课程', templateId: c.origin?.templateId ?? 'tpl-practice', status: 'published', lessonCount: c.lessons.length, updatedAt: c.origin ? `${c.origin.author}制作` : '' }; }) });
  }
  if (path === '/api/tutorial-agent/sources/upload' && method === 'POST') {
    const file = init?.body instanceof FormData ? init.body.get('file') : null;
    if (!(file instanceof File)) return fail('没有收到文件，请重新选择', 'INVALID_FORMAT');
    seq += 1;
    const okType = /\.(md|txt|pdf|docx?)$/i.test(file.name);
    const src: TutorialSource = okType && file.size > 0
      ? { id: `src-${seq}`, kind: 'upload', name: file.name, meta: `${(file.size / 1024).toFixed(1)} KB`, status: 'ready' }
      : { id: `src-${seq}`, kind: 'upload', name: file.name, meta: '未读取', status: 'failed', error: okType ? '文件是空的，换一个文件再试。' : '只支持 Markdown、TXT、PDF 和 Word 文档。' };
    sources.set(src.id, src); return ok(src);
  }
  if (path === '/api/tutorial-agent/sources' && method === 'POST') {
    seq += 1;
    const src: TutorialSource = body.kind === 'paste' ? { id: `src-${seq}`, kind: 'paste', name: `粘贴的文字（${String(body.text).slice(0, 12)}…）`, meta: `粘贴 · ${String(body.text).length} 字`, status: 'ready' }
      : { ...(body.kind === 'sample' ? sourceLibrary.sample : sourceLibrary.knowledge), id: `src-${seq}` };
    sources.set(src.id, src); return ok(src);
  }
  if (path === '/api/tutorial-agent/drafts' && method === 'POST') {
    const tpl = templates.find(t => t.id === body.templateId);
    if (!tpl) return fail('没有找到这个模板');
    seq += 1; const id = `draft-live-${seq}`;
    drafts.set(id, { id, title: body.title, templateId: tpl.id, templateName: tpl.name, sources: (body.sourceIds ?? []).map((s: string) => sources.get(s)).filter(Boolean), formats: body.formats, status: 'outlining', outline: draftSeeds.kbOutline.map(o => ({ ...o })), startedAt: now(), createdBy: 'me', courseId: undefined });
    return ok(draftView(drafts.get(id)!));
  }
  m = path.match(/^\/api\/tutorial-agent\/drafts\/([^/]+)(?:\/(outline|generate|publish|lessons\/([^/]+)\/retry))?$/);
  if (m) {
    const d = drafts.get(m[1]);
    if (!d) return fail('没有找到这份草稿，可能已被删除');
    const verb = m[2];
    if (!verb) return ok(draftView(d));
    if (verb === 'outline') { d.outline = body.outline; return ok(draftView(d)); }
    if (verb === 'generate') { Object.assign(d, { status: 'generating', startedAt: now(), frozenAt: undefined, lessons: undefined }); return ok(draftView(d)); }
    if (verb.startsWith('lessons/')) { d.failVideo?.delete(m[3]); Object.assign(d, { status: 'generating', startedAt: now() - genTotal(d) * 1000 + 1500, frozenAt: undefined }); return ok(draftView(d)); }
    if (verb === 'publish') {
      if (d.courseId) published.add(d.courseId);
      Object.assign(d, { status: 'published', publishedAt: `今天 ${clockText()}`, stats: { learners: 0, finished: 0, lessonFinished: d.outline.map(() => 0) } });
      return ok(draftView(d));
    }
  }
  return ok(null);
};

try { Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true }); } catch { /* 忽略 */ }
export {};
