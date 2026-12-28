// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { ContinuedFilm, PauseCreation, PausedCreation } from './PauseCreation';
import { inFilter, workStatus } from './WorksList';
import { FailureCard, QueueCard, RunProgress } from './RunProgress';
import { RunNoteComposer } from './RunNotes';
import { ProgressPreview } from './ResultPanel';
import type { QcRun, QcTemplate } from './types';

const api = vi.hoisted(() => ({ pause: vi.fn(), retry: vi.fn(), note: vi.fn(), preview: vi.fn() }));
vi.mock('@/services/real/webPages', () => ({ cancelDesignArtifactRun: api.pause }));
vi.mock('@/services/real/quickCreation', () => ({ retryQuickCreationRun: api.retry, addQuickCreationRunNote: api.note, readQuickCreationScenePreview: api.preview }));

it('同一版分镜第一次读取失败时，允许同时重新加载大画面和缩略图', async () => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private onChange: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.onChange([{ isIntersecting: true }]); }
    disconnect() {}
  });
  api.preview.mockResolvedValue({ success: false });
  const paused = { ...run, status: 'paused', stages: [], scenes: [
    { index: 1, title: '片头', status: 'ready', previewRevision: 'a'.repeat(64) },
  ] } as QcRun;
  await act(async () => { root.render(<ProgressPreview run={paused} template={{} as QcTemplate} />); });
  expect(api.preview).toHaveBeenCalledTimes(2);
  api.preview.mockResolvedValue({ success: true, data: { html: '<p>已保存的片头</p>' } });
  await click('重新加载预览');
  expect(host.querySelectorAll('iframe[data-qc="live-scene-frame"]')).toHaveLength(2);
  expect(host.textContent).not.toContain('预览暂不可用');
  expect(api.preview).toHaveBeenCalledTimes(4);
});

let host: HTMLDivElement;
let root: Root;
const run = { id: 'original', status: 'running', kind: 'video', canPause: true, isOwner: true } as QcRun;
const render = (child: ReactNode) => act(() => root.render(child));
const click = async (label: string) => {
  const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent === label);
  expect(button?.disabled).toBe(false);
  await act(async () => { button!.click(); });
};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('续做成片先展示首次提交到成片的时间，展开再看本轮执行时间', async () => {
  render(<RunProgress run={{ ...run, status: 'done', stages: [], elapsedSec: 166, submissionToFilmSec: 687 }} />);
  expect(host.textContent).toContain('共用时 11 分 27 秒');
  expect(host.textContent).not.toContain('2 分 46 秒');
  await act(async () => { host.querySelector('button')!.click(); });
  expect(host.textContent).toContain('共用时 11 分 27 秒');
  expect(host.textContent).toContain('本轮运行 2 分 46 秒');
  expect(host.textContent).toContain('首次提交');
  expect(host.textContent).toContain('等待');
});

it('缺少完整记录时只说本轮，用时不影响试看和网页', () => {
  const done = { ...run, status: 'done' as const, stages: [], elapsedSec: 166 };
  render(<RunProgress run={done} />);
  expect(host.textContent).toContain('本轮用时 2 分 46 秒');
  render(<RunProgress run={{ ...done, status: 'trial-ready' }} />);
  expect(host.textContent).toContain('试看已完成，用时 2 分 46 秒');
  render(<RunProgress run={{ ...done, kind: 'web' }} />);
  expect(host.textContent).toContain('全部完成，用时 2 分 46 秒');
});

it('失败后只在对话中给出一次原因，回看原稿和返回处理入口都不会重新排队', async () => {
  const onReview = vi.fn();
  const onShowFailure = vi.fn();
  const onAction = vi.fn();
  const failure = { stageKey: 'script', saved: ['稿件'], actions: ['requeue'], message: '上游服务余额不足' } satisfies NonNullable<QcRun['failure']>;
  const failed: QcRun = { ...run, status: 'failed', stages: [], elapsedSec: 21, failure,
    attachments: [{ id: 'doc', name: '原文', kind: 'doc', status: 'ready', meta: 'Markdown' }] };
  render(<>
    <RunProgress run={failed} />
    <FailureCard failure={failure} onAction={onAction} />
    <ProgressPreview run={failed} template={{} as QcTemplate} onReview={onReview} onShowFailure={onShowFailure} />
  </>);
  expect(host.textContent?.split(failure.message)).toHaveLength(2);
  expect(host.textContent).toContain('生成未完成');
  expect(host.querySelector('.qc-skel, .qc-bar-live')).toBeNull();
  await click('查看原稿');
  await click('查看原因和处理方式');
  expect(onReview).toHaveBeenCalledTimes(1);
  expect(onShowFailure).toHaveBeenCalledTimes(1);
  expect(onAction).not.toHaveBeenCalled();
  expect(host.querySelector('[data-qc="recover-primary"]')).not.toBeNull();
});

it('仅有检查点摘要时不推断幕数、伪造分镜或展示无内容的原稿入口', () => {
  const failed: QcRun = { ...run, status: 'failed', attachments: [], stages: [], failure: {
    stageKey: 'scene', unitIndex: 7, completedScenes: 3, saved: [], message: '生成中断', actions: ['resume'],
  } };
  render(<ProgressPreview run={failed} template={{} as QcTemplate} onReview={vi.fn()} />);
  expect(host.textContent).toContain('已保留 3 幕，第 7 幕未完成');
  expect(host.querySelector('[data-scene], .qc-skel, [data-qc="review-failed-film"]')).toBeNull();
  expect(api.preview).not.toHaveBeenCalled();
});

it('生成中和已暂停任务保留原来的预览状态', () => {
  const current = { ...run, stages: [] };
  render(<ProgressPreview run={current} template={{} as QcTemplate} />);
  expect(host.querySelector('.qc-skel')).not.toBeNull();
  render(<ProgressPreview run={{ ...current, status: 'paused' }} template={{} as QcTemplate} />);
  expect(host.querySelector('[data-qc="paused-empty"]')).not.toBeNull();
  expect(host.querySelector('[data-qc="failed-film-preview"], .qc-skel')).toBeNull();
});

it('只对本人且仍能停下的任务展示暂停，确认前不发请求，收到请求后等待服务确认', async () => {
  for (const state of [{ isOwner: false }, { canPause: false }, { status: 'done' as const }]) {
    render(<PauseCreation run={{ ...run, ...state }} />);
    expect(host.textContent).toBe('');
  }
  render(<PauseCreation run={run} />);
  await click('暂停');
  await click('取消');
  expect(api.pause).not.toHaveBeenCalled();
  await click('暂停');
  api.pause.mockResolvedValueOnce({ success: true, data: { cancelRequested: true } });
  await click('确认暂停');
  expect(api.pause).toHaveBeenCalledWith(run.id);
  expect(host.textContent).toContain('正在暂停');
  expect(host.querySelector('button')).toBeNull();
  render(<PauseCreation run={{ ...run, status: 'paused' }} />);
  expect(host.textContent).toBe('');
});

it('排队时解释退出队列，冲突时显示真实错误', async () => {
  render(<PauseCreation run={{ ...run, status: 'queued' }} />);
  await click('退出排队');
  expect(host.textContent).toContain('位置让给下一位');
  api.pause.mockResolvedValueOnce({ success: false, error: { message: '已进入保存' } });
  await click('确认退出排队');
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('已进入保存');
});

it.each([
  [true, false, 'resume'],
  [false, false, 'requeue'],
  [true, true, 'requeue'],
] as const)('有断点 %s，手动重来 %s，补充要求随继续提交', async (retained, restart, action) => {
  const failure = { actions: retained ? ['resume', 'requeue'] : ['requeue'] };
  const saved = vi.fn();
  const changed = { id: 'next' };
  const paused = { ...run, status: 'paused', failure, canAddNotes: true } as QcRun;
  api.retry.mockResolvedValueOnce({ success: true, data: changed });
  render(<><PausedCreation run={paused} busy={false} onRefresh={vi.fn()} />
    <RunNoteComposer run={paused} onSaved={saved} onOpenWebEdit={vi.fn()} /></>);
  const text = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, '第二幕改成水彩');
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  if (restart) {
    await click('从头重新做');
    await click('取消');
    expect(api.retry).not.toHaveBeenCalled();
    await click('从头重新做');
    expect(api.retry).not.toHaveBeenCalled();
    await click('确认从头做');
  } else await click('继续');
  expect(api.retry).toHaveBeenCalledTimes(1);
  expect(api.retry).toHaveBeenCalledWith('original', expect.objectContaining({ action, note: '第二幕改成水彩', noteId: expect.stringMatching(/^[a-f0-9]{32}$/) }));
  expect(saved).toHaveBeenCalledWith(changed);
});

it('有空位但没有接单时不承诺即将开始，不展示其他人的明细', () => {
  const queue = { capacity: 1, position: 1, ahead: 0, running: 0, startInSec: 0, waitedSec: 73, shared: true };
  render(<QueueCard run={{ ...run, status: 'queued', queue }} />);
  expect(host.textContent).toContain('还没开始处理');
  expect(host.textContent).toContain('01:13');
  expect(host.textContent).not.toContain('即将开始');
  expect(host.querySelector('button')).toBeNull();
});

it('暂停时单独发送只保存要求，不会开始制作', async () => {
  const paused = { ...run, status: 'paused', canAddNotes: true } as QcRun;
  api.note.mockResolvedValueOnce({ success: true, data: paused });
  render(<RunNoteComposer run={paused} onSaved={vi.fn()} onOpenWebEdit={vi.fn()} />);
  const text = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, '换成暖色');
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('发送');
  expect(api.note).toHaveBeenCalledWith(run.id, expect.any(String), '换成暖色');
  expect(api.retry).not.toHaveBeenCalled();
  expect(host.textContent).toContain('继续时一起用上');
});

it.each([
  ['done', '查看成片'], ['trial-ready', '查看试看'],
] as const)('旧记录打开已交付的 %s，不重新排队，也能单独带回原稿', async (status, label) => {
  const open = vi.fn(), revise = vi.fn();
  render(<ContinuedFilm result={{ id: 'child', status }} onOpen={open} onRevise={revise} />);
  await click(label);
  expect(open).toHaveBeenCalledWith('child');
  expect(revise).not.toHaveBeenCalled();
  await click('用原稿新建');
  expect(revise).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  expect(api.retry).not.toHaveBeenCalled();
  expect(api.note).not.toHaveBeenCalled();
});

it('续做只提示实际保留期限，进度不再可用时明确告知会重新生成', async () => {
  const expiry = '2026-12-21T16:45:32Z';
  const paused = { ...run, status: 'paused', pause: { from: 'running', progressExpiresAt: expiry },
    failure: { actions: ['resume', 'requeue'] } } as QcRun;
  render(<PausedCreation run={paused} busy={false} onRefresh={vi.fn()} />);
  expect(host.querySelector('time')?.dateTime).toBe(expiry);
  expect(host.textContent).toContain('前继续');
  const expired = { ...paused, pause: { from: 'running' }, failure: { actions: ['requeue'] } } as QcRun;
  api.retry.mockResolvedValueOnce({ success: true, data: { id: 'new-run' } });
  render(<><PausedCreation run={expired} busy={false} onRefresh={vi.fn()} />
    <RunNoteComposer run={expired} onSaved={vi.fn()} onOpenWebEdit={vi.fn()} /></>);
  expect(host.querySelector('time')).toBeNull();
  expect(host.textContent).not.toContain('继续');
  expect(host.textContent).toContain('下次制作时生效');
  expect(host.textContent).toContain('没有可续做的进度');
  await click('用原稿重新生成');
  expect(api.retry).toHaveBeenCalledWith(run.id, expect.objectContaining({ action: 'requeue' }));
});

it('退出排队没有断点时可直接重新排队，不出现从头做', async () => {
  const paused = { ...run, status: 'paused', pause: { from: 'queued' }, failure: { actions: ['requeue'] } } as QcRun;
  api.retry.mockResolvedValueOnce({ success: true, data: { id: 'next' } });
  render(<><PausedCreation run={paused} busy={false} onRefresh={vi.fn()} />
    <RunNoteComposer run={paused} onSaved={vi.fn()} onOpenWebEdit={vi.fn()} /></>);
  expect(host.textContent).not.toContain('从头重新做');
  await click('重新排队');
  expect(api.retry).toHaveBeenCalledWith(run.id, expect.objectContaining({ action: 'requeue' }));
});

it('进度暂时不可查时不会无提示地重新制作', async () => {
  const refresh = vi.fn();
  const paused = { ...run, status: 'paused', pause: { progressUnknown: true }, failure: { actions: ['requeue'] } } as QcRun;
  render(<PausedCreation run={paused} busy={false} onRefresh={refresh} />);
  await click('重新检查进度');
  expect(refresh).toHaveBeenCalledOnce();
  await click('从头重新做');
  await click('取消');
  expect(api.retry).not.toHaveBeenCalled();
});

it('生成服务未就绪时保留补充内容，说明暂时不能继续，重试只发一次', async () => {
  const paused = { ...run, status: 'paused', failure: { actions: ['resume', 'requeue'] } } as QcRun;
  const failed = vi.fn();
  const saved = vi.fn();
  api.retry.mockResolvedValueOnce({ success: false, error: { code: 'RUNTIME_NOT_READY', message: '请检查输入' } })
    .mockResolvedValueOnce({ success: true, data: { id: 'new' } });
  render(<><PausedCreation run={paused} busy={false} onRefresh={vi.fn()} />
    <RunNoteComposer run={paused} onActionError={failed} onSaved={saved} onOpenWebEdit={vi.fn()} /></>);
  const text = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, '最后一幕用暖色');
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('继续');
  expect(failed).toHaveBeenLastCalledWith(expect.stringContaining('生成服务暂时不可用'));
  expect(text.value).toBe('最后一幕用暖色');
  expect(saved).not.toHaveBeenCalled();
  await click('继续');
  expect(api.retry).toHaveBeenCalledTimes(2);
  expect(api.retry.mock.calls[1]).toEqual(api.retry.mock.calls[0]);
  expect(saved).toHaveBeenCalledOnce();
});

it('暂停归入进行中，失败、试看确认仍需处理', () => {
  const item = { status: 'paused' } as Parameters<typeof inFilter>[0];
  for (const status of ['paused', 'failed'] as const) {
    const original = { ...item, status, continued: true };
    expect(inFilter(original, 'all')).toBe(true);
    expect(inFilter(original, 'active')).toBe(false);
    expect(inFilter(original, 'attention')).toBe(false);
    expect(workStatus(original).label).toBe('已有结果');
  }
  expect(inFilter(item, 'active')).toBe(true);
  expect(inFilter(item, 'attention')).toBe(false);
  expect(inFilter({ ...item, status: 'failed' }, 'attention')).toBe(true);
  expect(inFilter({ ...item, status: 'trial-ready' }, 'attention')).toBe(true);
});

it('满员时说明容量和位置，不承诺没有依据的开始时间', () => {
  render(<QueueCard run={{ ...run, status: 'queued', queue: { capacity: 2, position: 2, ahead: 1, running: 2, shared: true } }} />);
  expect(host.textContent).toContain('排队中 · 第 2 位');
  expect(host.textContent).toContain('同时最多生成 2 个');
  expect(host.textContent).toContain('网页和视频轮流制作');
  expect(host.textContent).not.toContain('接单');
});
