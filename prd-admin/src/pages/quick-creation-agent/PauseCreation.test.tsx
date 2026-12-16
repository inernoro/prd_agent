// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { PauseCreation } from './PauseCreation';
import { QueueCard } from './RunProgress';
import { RunNoteComposer } from './RunNotes';
import type { QcRun } from './types';

const api = vi.hoisted(() => ({ pause: vi.fn(), retry: vi.fn() }));
vi.mock('@/services/real/webPages', () => ({ cancelDesignArtifactRun: api.pause }));
vi.mock('@/services/real/quickCreation', () => ({ retryQuickCreationRun: api.retry }));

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

it('只对本人且仍能停下的任务展示暂停，确认前不发请求，收到请求后等待服务确认', async () => {
  for (const state of [{ isOwner: false }, { canPause: false }, { status: 'done' as const }]) {
    render(<PauseCreation run={{ ...run, ...state }} />);
    expect(host.textContent).toBe('');
  }
  render(<PauseCreation run={run} />);
  await click('暂停创作');
  await click('取消');
  expect(api.pause).not.toHaveBeenCalled();
  await click('暂停创作');
  api.pause.mockResolvedValueOnce({ success: true, data: { cancelRequested: true } });
  await click('确认暂停');
  expect(api.pause).toHaveBeenCalledWith(run.id);
  expect(host.textContent).toContain('等待生成服务确认');
  expect(host.querySelector('button')).toBeNull();
  render(<PauseCreation run={{ ...run, status: 'paused' }} />);
  expect(host.textContent).toBe('');
});

it('排队时解释退出队列，冲突时显示真实错误', async () => {
  render(<PauseCreation run={{ ...run, status: 'queued' }} />);
  await click('暂停创作');
  expect(host.textContent).toContain('退出队列');
  api.pause.mockResolvedValueOnce({ success: false, error: { message: '已进入保存' } });
  await click('确认暂停');
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('已进入保存');
});

it.each([
  [true, false, '从断点继续', 'resume'],
  [false, false, '用原稿重新排队', 'requeue'],
  [true, true, '用原稿重新排队', 'requeue'],
] as const)('有断点 %s，手动重来 %s，补充要求随继续提交', async (retained, restart, button, action) => {
  const failure = { actions: retained ? ['resume', 'requeue'] : ['requeue'] };
  const saved = vi.fn();
  const changed = { id: 'next' };
  api.retry.mockResolvedValueOnce({ success: true, data: changed });
  render(<RunNoteComposer run={{ ...run, status: 'paused', failure } as QcRun} onSaved={saved} onOpenWebEdit={vi.fn()} />);
  const text = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, '第二幕改成水彩');
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  if (restart) act(() => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  await click(button);
  expect(api.retry).toHaveBeenCalledTimes(1);
  expect(api.retry).toHaveBeenCalledWith('original', expect.objectContaining({ action, note: '第二幕改成水彩', noteId: expect.stringMatching(/^[a-f0-9]{32}$/) }));
  expect(saved).toHaveBeenCalledWith(changed);
});

it('有空位但没有接单时不承诺即将开始，不展示其他人的明细', () => {
  const queue = { capacity: 1, position: 1, ahead: 0, running: 0, startInSec: 0, waitedSec: 73, shared: true };
  render(<QueueCard run={{ ...run, status: 'queued', queue }} />);
  expect(host.textContent).toContain('还未接单');
  expect(host.textContent).toContain('01:13');
  expect(host.textContent).not.toContain('即将开始');
  expect(host.querySelector('button')).toBeNull();
});
