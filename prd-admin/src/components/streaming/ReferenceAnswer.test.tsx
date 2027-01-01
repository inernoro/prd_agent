// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { connectSse, type ConnectSseOptions } from '@/lib/useSseStream';
import { AiComposer } from '@/components/design/AiComposer';
import { useReferenceQa } from './useReferenceQa';
import { ReferenceAnswer } from './ReferenceAnswer';

vi.mock('@/lib/useSseStream', () => ({ connectSse: vi.fn() }));

describe('带引用的问答', () => {
  let host: HTMLDivElement;
  let root: Root;
  const stream = vi.mocked(connectSse);
  const onModelChange = vi.fn();
  const field = () => host.querySelector('textarea')!;
  const button = () => host.querySelector<HTMLButtonElement>('.ai-submit')!;
  const question = (text: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text);
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => button().click());
  };
  const emit = (req: ConnectSseOptions, event: string, data?: unknown) =>
    req.onEvent({ event, data: JSON.stringify(data) });

  function Example({ topic = '入职' }: { topic?: string }) {
    const qa = useReferenceQa({
      sessionPrefix: topic, scope: { referenceStoreIds: [topic], webSearch: true },
      url: '/qa/stream', onModelChange,
    });
    return <>
      <div ref={qa.scrollRef}>{qa.turns.map(turn => <ReferenceAnswer key={turn.id} turn={turn} />)}</div>
      <AiComposer placeholder="提问" value={qa.input} onChange={qa.setInput} disabled={!qa.input.trim()}
        onSubmit={() => void qa.send()} busy={qa.isStreaming} onStop={qa.abort} />
    </>;
  }
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => root.render(<Example />));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it('所有阶段只留一处等待提示，回答后显示同一轮的资料和模型', async () => {
    let finish!: () => void;
    stream.mockImplementation(req => new Promise(resolve => {
      emit(req, 'phase', { message: '正在检索入职手册' });
      emit(req, 'model', { model: 'A', platform: '平台' });
      emit(req, 'reference', { items: [{ entryId: 'ref', title: '员工手册', chars: 512 }] });
      finish = () => {
        emit(req, 'typing', { text: '去看' });
        emit(req, 'typing', { text: '**手册**。' });
        emit(req, 'done');
        emit(req, 'typing', { text: '重复帧' });
        resolve({ success: true });
      };
    }));
    const control = button();
    question('去哪看？');
    expect(host.querySelectorAll('[role=status]')).toHaveLength(1);
    expect(host.textContent).toContain('正在检索入职手册');
    await act(async () => finish());
    expect(host.querySelector('.ai-answer strong')?.textContent).toBe('手册');
    expect(host.querySelectorAll('[role=status]')).toHaveLength(0);
    expect(host.textContent).toContain('员工手册512 字');
    expect(host.textContent).toContain('A · 平台');
    expect(host.textContent).toContain('已允许补充模型知识');
    expect(host.textContent).not.toContain('重复帧');
    expect(button()).toBe(control);
    question('翻到哪一页？');
    expect(stream.mock.calls[1][0].body).toMatchObject({
      referenceStoreIds: ['入职'], history: [
        { role: 'user', content: '去哪看？' }, { role: 'assistant', content: '去看**手册**。' },
      ],
    });
  });
  it('没有完成事件就断开，保留片段、恢复发送，追问不携带残缺轮次', async () => {
    stream.mockImplementationOnce(async req => {
      emit(req, 'typing', { text: '只收到这半句' });
      return { success: true };
    }).mockResolvedValueOnce({ success: false, errorMessage: '连接中断' });
    await act(async () => { question('查手册'); });
    expect(host.querySelector('[role=alert]')?.textContent).toContain('中断');
    expect(host.querySelector('.ai-answer')?.textContent).toContain('只收到这半句');
    expect(button().getAttribute('aria-label')).toBe('发送');
    await act(async () => { question('再查'); });
    expect(stream.mock.calls[1][0].body).toMatchObject({ history: [] });
    expect(host.querySelectorAll('[role=alert]')).toHaveLength(2);
  });
  it('停止或换分类后，迟到的正文和模型都不再生效', async () => {
    const requests: ConnectSseOptions[] = [];
    stream.mockImplementation(req => {
      requests.push(req);
      return new Promise(resolve => req.signal.addEventListener('abort', () => resolve({ success: true })));
    });
    question('第一个问题');
    expect(button().getAttribute('aria-label')).toBe('停止回答');
    await act(async () => button().click());
    expect(requests[0].signal.aborted).toBe(true);
    expect(host.textContent).toContain('已停止回答');
    question('第二个问题');
    expect(requests[1].body).toMatchObject({ history: [] });
    await act(async () => root.render(<Example topic="福利" />));
    expect(requests[1].signal.aborted).toBe(true);
    for (const req of requests) {
      emit(req, 'typing', { text: '旧回答' });
      emit(req, 'model', { model: '旧模型' });
    }
    expect(onModelChange).toHaveBeenLastCalledWith(null);
    expect(host.textContent).not.toMatch(/旧|问题|停止/);
    question('第三个问题');
    expect(requests[2].body).toMatchObject({ referenceStoreIds: ['福利'], history: [] });
  });
});
