// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lessonSource, listenForLesson, parseOperation } from '../lessonChannel';
import { readProgress, saveProgress } from '@/services/real/projectLessons';
import { fail, ok } from '@/types/api';

vi.mock('@/services/real/projectLessons', () => ({ readProgress: vi.fn(), saveProgress: vi.fn() }));

const origin = 'https://course.example.org';
const lesson = { id: 'steps', title: '互动课', entryUrl: origin + '/lesson.html', version: 'v2' };
const revision = '8'.repeat(32);
const progress = { history: [0 as const], revision, allowImport: false };
const request = { type: 'map:lesson:request', id: crypto.randomUUID(), version: 'v2', op: 'step', action: 0, revision };
const postMessage = vi.fn();
const source = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
const ready = vi.fn();
let active = true;
let close: () => void;

function send(fields = {}, from = origin, sender = source.contentWindow) {
  window.dispatchEvent(new MessageEvent('message', { data: { ...request, ...fields }, origin: from, source: sender }));
}

async function connect() {
  vi.mocked(readProgress).mockResolvedValueOnce(ok(progress));
  send({ op: 'load' });
  await Promise.resolve();
  expect(ready).toHaveBeenCalledOnce();
  vi.mocked(readProgress).mockClear();
  postMessage.mockClear();
}

beforeEach(() => {
  vi.resetAllMocks();
  active = true;
  close = listenForLesson({ lesson, source, origin, current: () => active, ready });
});
afterEach(() => close());

describe('课程进度消息', () => {
  it('只允许配置里的独立 HTTPS 课件', () => {
    expect(lessonSource(lesson.entryUrl, 'https://map.example.org')?.href).toBe(lesson.entryUrl + '?map=1');
    for (const url of [lesson.entryUrl, '/local', 'http://other.example.org/lesson.html',
      'https://a@other.example.org/lesson.html', 'https://other.example.org/page.html?url=other', 'data:text/html,abc'])
      expect(lessonSource(url, origin)).toBeNull();
  });

  it('只收当前窗口、当前账号、有效版本的消息', () => {
    send({ op: 'load' }, origin + '.invalid');
    send({ op: 'load' }, origin, window);
    send({ op: 'load', type: 'unrelated' });
    send({ op: 'load', id: '' });
    expect(postMessage).not.toHaveBeenCalled();
    send({ op: 'load', version: 'v1' });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ code: 'LESSON_VERSION' }), origin);
    active = false;
    send({ op: 'load' });
    expect(ready).not.toHaveBeenCalled();
    expect(saveProgress).not.toHaveBeenCalled();
    expect(readProgress).not.toHaveBeenCalled();
  });

  it('课程首次读取进度前，答题、重置、导入和无效操作均不打开画面或写入进度', () => {
    send();
    send({ op: 'reset' });
    send({ op: 'import', history: [1] });
    send({ op: 'unknown' });
    expect(ready).not.toHaveBeenCalled();
    expect(readProgress).not.toHaveBeenCalled();
    expect(saveProgress).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(4);
  });

  it('白名单重建操作，不转发账号、路径或额外记录', async () => {
    await connect();
    vi.mocked(saveProgress).mockResolvedValue(ok({ ...progress, privateField: 'never share' }));
    send({ userId: 'other', url: '/other', history: [2] });
    await Promise.resolve();
    expect(saveProgress).toHaveBeenCalledWith(lesson, { op: 'step', revision, action: 0 }, expect.any(AbortSignal));
    expect(postMessage).toHaveBeenCalledWith({
      id: request.id, type: 'map:lesson:result', status: 'ok', progress,
    }, origin);
  });

  it('不允许写入无效选项、任意进度和无版本更新', () => {
    for (const params of [{ action: 3 }, { action: '0' }, { op: 'import', history: [null] },
      { op: 'save' }, { revision: '' }]) expect(parseOperation({ ...request, ...params })).toBeNull();
    expect(parseOperation({ op: 'reset', revision })).toEqual({ op: 'reset', revision });
    expect(parseOperation({ op: 'import', revision, history: [1, 'next'] })).toEqual({ op: 'import', revision, history: [1, 'next'] });
  });

  it('冲突时只读取同一门课的最新记录，不重放丢失的写入', async () => {
    await connect();
    vi.mocked(saveProgress).mockResolvedValue(fail('LESSON_STALE', '冲突'));
    vi.mocked(readProgress).mockResolvedValue(ok(progress));
    send();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
    expect(ready).toHaveBeenCalledOnce();
    expect(saveProgress).toHaveBeenCalledTimes(1);
    expect(readProgress).toHaveBeenCalledWith(lesson, expect.any(AbortSignal));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ status: 'conflict', progress }), origin);
  });

  it('忙时拒绝第二次写入，换账号后丢弃前一次回复', async () => {
    await connect();
    vi.mocked(saveProgress).mockResolvedValue(ok(progress));
    send();
    send({ id: crypto.randomUUID() });
    active = false;
    await Promise.resolve();
    expect(saveProgress).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }), origin);
  });

  it('超时、会话失效和关闭页面不会暴露原始错误或过期进度', async () => {
    vi.mocked(readProgress).mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce(fail('UNAUTHORIZED', 'private'))
      .mockResolvedValueOnce(ok(progress));
    send({ op: 'load' });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
    send({ op: 'load' });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
    expect(ready).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', code: 'SESSION_ENDED' }), origin);
    expect(JSON.stringify(postMessage.mock.calls)).not.toContain('private');
    send({ op: 'load' });
    close();
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledTimes(2);
  });
});
